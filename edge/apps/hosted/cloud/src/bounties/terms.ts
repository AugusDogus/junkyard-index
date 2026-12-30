import {
  BountyStatus,
  bountyFees,
  DeliveryPreference,
  sameTerms,
  type BountyCommand,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { BountyProblem } from "./store.ts";

type ChangeCommand = Extract<BountyCommand, { readonly action: "change_terms" }>;

const OpenRow = Schema.Struct({
  buyer_user_id: Schema.String,
  status: BountyStatus,
  delivery_preference: DeliveryPreference,
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
});

/** Changes what an open request offers. Returns how the part could reach the buyer before. */
export const changeTerms = Effect.fnUntraced(function* (userId: string, command: ChangeCommand) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // Sending an offer takes the same lock, so each sees what the other saved.
        const [bounty] = yield* Schema.decodeUnknownEffect(Schema.Array(OpenRow))(
          yield* sql`SELECT buyer_user_id, status, delivery_preference, bounty_cents, shipping_cents,
              platform_fee_bps
            FROM bounties.bounty WHERE id = ${command.bountyId}::uuid FOR UPDATE`,
        );

        if (!bounty) return yield* new BountyProblem({ status: 404, message: "Bounty not found." });

        if (bounty.buyer_user_id !== userId)
          return yield* new BountyProblem({
            status: 403,
            message: "Only the buyer who posted this bounty can change it.",
          });

        if (bounty.status !== "open")
          return yield* new BountyProblem({
            status: 409,
            message: "This bounty is not open any more, so it cannot be changed.",
          });

        const stored = {
          deliveryPreference: bounty.delivery_preference,
          bountyCents: bounty.bounty_cents,
          shippingCents: bounty.shipping_cents,
        };

        const fees = bountyFees(command, bounty.platform_fee_bps);

        // Saved before, and the answer got lost on its way.
        if (sameTerms(stored, { ...command, ...fees })) return stored.deliveryPreference;

        const offers = yield* sql`SELECT 1 FROM bounties.offer
          WHERE bounty_id = ${command.bountyId}::uuid AND status = 'pending' LIMIT 1`;

        if (offers.length > 0)
          return yield* new BountyProblem({
            status: 409,
            message:
              "Nothing was changed. You have an offer on the current terms. Accept it, or cancel this bounty and post it again.",
          });

        if (!sameTerms(command.seenTerms, stored))
          return yield* new BountyProblem({
            status: 409,
            message:
              "Nothing was saved, because this request was changed somewhere else meanwhile. Check the current terms, then save again.",
          });

        yield* sql`UPDATE bounties.bounty
          SET delivery_preference = ${command.deliveryPreference},
              bounty_cents = ${fees.bountyCents},
              shipping_cents = ${fees.shippingCents},
              platform_fee_cents = ${fees.platformFeeCents},
              updated_at = now()
          WHERE id = ${command.bountyId}::uuid`;

        return bounty.delivery_preference;
      }),
    )
    .pipe(
      Effect.catchTag(["SqlError", "SchemaError"], (error) =>
        Effect.logError("Bounty terms were not changed", {
          bountyId: command.bountyId,
          tag: error._tag,
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new BountyProblem({
                status: 503,
                message: "We cannot tell if this was saved. Save it again.",
              }),
            ),
          ),
        ),
      ),
    );
});
