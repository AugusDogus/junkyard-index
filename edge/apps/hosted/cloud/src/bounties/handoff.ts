import {
  BountyStatus,
  DeliveryMethod,
  deliveryMethodFor,
  DeliveryPreference,
  EscrowStatus,
  isHandoffOpen,
  type BountyHandoff,
  type BuyerContact,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Cause, Effect, Schema, type Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { sessionIdentity } from "../account/session.ts";
import { reportFailure } from "../telemetry/sentry.ts";
import { publicName } from "./public-name.ts";
import {
  BountyStripeError,
  bountyStripeConnectSettings,
  readCheckoutContact,
  type BountyStripeConnect,
} from "./stripe-connect.ts";

export type BountyHandoffResult =
  | { readonly ok: true; readonly handoff: BountyHandoff }
  | { readonly ok: false; readonly status: 401 | 404 | 409 | 503; readonly message: string };

const HandoffRow = Schema.Struct({
  buyer_user_id: Schema.String,
  status: BountyStatus,
  escrow_status: EscrowStatus,
  delivery_preference: DeliveryPreference,
  offered_delivery: Schema.NullOr(DeliveryMethod),
  yard_name: Schema.NullOr(Schema.String),
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
  puller_user_id: Schema.String,
  buyer_name: Schema.NullOr(Schema.String),
  buyer_email: Schema.String,
  puller_name: Schema.NullOr(Schema.String),
  puller_email: Schema.String,
  shipped_long_ago: Schema.Boolean,
  pulled_long_ago: Schema.Boolean,
  disputed: Schema.Boolean,
  buyer_problem_open: Schema.Boolean,
});

/** Nobody has to confirm, so an address would otherwise stay open for good. */
const OPEN_DAYS = 30;

const refuse = (status: 401 | 404 | 409 | 503, message: string) =>
  ({ ok: false, status, message }) satisfies BountyHandoffResult;

/** Decides who may see the details and whether they still may, before Stripe is asked for them. */
export const readHandoff = Effect.fnUntraced(function* (
  connect: BountyStripeConnect,
  userId: string,
  bountyId: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(HandoffRow))(
    yield* sql`SELECT
        b.buyer_user_id,
        b.status,
        b.escrow_status,
        b.delivery_preference,
        to_jsonb(o)->>'delivery_method' AS offered_delivery,
        o.yard_name,
        b.stripe_payment_intent_id,
        puller.id AS puller_user_id,
        buyer.name AS buyer_name,
        buyer.email AS buyer_email,
        puller.name AS puller_name,
        puller.email AS puller_email,
        coalesce(b.shipped_at < now() - make_interval(days => ${OPEN_DAYS}), false) AS shipped_long_ago,
        coalesce(b.pulled_at < now() - make_interval(days => ${OPEN_DAYS}), false) AS pulled_long_ago,
        EXISTS (SELECT 1 FROM bounties.problem p
          WHERE p.bounty_id = b.id AND p.source = 'dispute') AS disputed,
        EXISTS (SELECT 1 FROM bounties.problem p
          WHERE p.bounty_id = b.id AND p.source = 'buyer' AND p.resolved_at IS NULL) AS buyer_problem_open
      FROM bounties.bounty b
      JOIN auth."user" buyer ON buyer.id = b.buyer_user_id
      JOIN auth."user" puller ON puller.id = b.claimed_by_user_id
      LEFT JOIN bounties.offer o ON o.id = b.accepted_offer_id
      WHERE b.id = ${bountyId}::uuid`,
  );

  // Someone else's bounty looks the same as none.
  if (!row || (userId !== row.buyer_user_id && userId !== row.puller_user_id))
    return refuse(404, "Bounty not found.");

  if (!isHandoffOpen(row.status, row.escrow_status) || row.stripe_payment_intent_id === null)
    return refuse(409, "These details are shown only while the payment is held.");

  // For good, also after we win: the privacy page says a dispute ends this.
  if (row.disputed)
    return refuse(
      409,
      "These details are closed because the buyer’s bank questioned the payment. Email support@junkyardindex.com with any question.",
    );

  const method = deliveryMethodFor(row.delivery_preference, row.offered_delivery);

  // A part that was pulled and never sent on would otherwise leave the address open for good.
  const last = method === "ship" && row.status === "shipped" ? "shipped" : "pulled";

  // While we look into the buyer's problem, the two may still need each other.
  if (!row.buyer_problem_open && (last === "shipped" ? row.shipped_long_ago : row.pulled_long_ago))
    return refuse(
      409,
      `We close these details ${OPEN_DAYS} days after the part is ${last}. The payment is still held. Email support@junkyardindex.com if you still need them.`,
    );

  const { phone, shipTo } = yield* readCheckoutContact(connect, row.stripe_payment_intent_id);
  const buyerName = publicName(row.buyer_name, "Buyer");
  const puller = { name: publicName(row.puller_name, "Puller"), email: row.puller_email };

  const contact: BuyerContact =
    phone === null ? { by: "email", email: row.buyer_email } : { by: "phone", phone };

  if (method === "pickup")
    return {
      ok: true,
      handoff: { kind: "pickup", buyerName, contact, puller, yardName: row.yard_name },
    } satisfies BountyHandoffResult;

  return {
    ok: true,
    handoff:
      shipTo === null
        ? { kind: "address_missing", buyerName, contact, puller }
        : { kind: "ship", shipTo, contact, puller },
  } satisfies BountyHandoffResult;
});

export const readBountyHandoff = Effect.fnUntraced(function* (
  cookie: string,
  bountyId: string,
  secret: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const identity = cookie ? yield* sessionIdentity(cookie, secret) : null;

    if (!identity) return refuse(401, "Sign in to see these details.");

    const connect = yield* bountyStripeConnectSettings;

    if (!connect) return refuse(503, "Bounty payments are not enabled on this environment yet.");

    return yield* readHandoff(connect, identity.id, bountyId);
  }).pipe(
    // Only fixed identifiers are logged: anything longer could quote an address.
    Effect.catch((error) =>
      Effect.logError("Bounty handoff could not be read", {
        bountyId,
        tag: error._tag,
        ...(error instanceof BountyStripeError
          ? { stripeOperation: error.operation, stripeStatus: error.status }
          : undefined),
      }).pipe(
        Effect.andThen(reportFailure("account.readBountyHandoff")(Cause.fail(error))),
        Effect.as(refuse(503, "We could not load these details. Try again.")),
      ),
    ),
  );
});
