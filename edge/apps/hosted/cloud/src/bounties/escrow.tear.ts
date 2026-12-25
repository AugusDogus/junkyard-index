import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { PgliteClient } from "@effect/sql-pglite";
import type { BountyStatus, EscrowStatus } from "@junkyard-index/hosted-cloud-web/bounties";
import { createHmac } from "node:crypto";
import { Clock, ConfigProvider, Effect, ManagedRuntime, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { savePullerStripeAccount } from "./escrow-store.ts";
import {
  executeBountyCommand,
  executePayoutTransfer,
  openEscrowCheckout,
  receiveBountyStripeWebhook,
} from "./service.ts";
import { bountyStripeConnectKey, type BountyStripeConnect } from "./stripe-connect.ts";
import type { ZipGeoLookup } from "./store.ts";

const WEBHOOK_SECRET = "whsec_tear_bounty_test_secret";
const STRIPE_SECRET = "sk_test_tear_bounty_secret";

const BUYER = { id: "buyer-1", email: "buyer@example.invalid" } as const;
const PULLER_1 = { id: "puller-1", email: "puller1@example.invalid" } as const;
const PULLER_2 = { id: "puller-2", email: "puller2@example.invalid" } as const;

const SAMPLE_PROOF =
  "/api/inventory-photos/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const stubZip: ZipGeoLookup = () =>
  Effect.succeed({ city: "Austin", stateAbbr: "TX", lat: 30.2672, lng: -97.7431 });

const STRIPE_CONFIG_LAYER = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    [bountyStripeConnectKey]: JSON.stringify({
      secretKey: STRIPE_SECRET,
      webhookSecret: WEBHOOK_SECRET,
      enabled: true,
    }),
    JUNKYARD_PRODUCTION_WRITES: "false",
  }),
);

type PullerId = "puller-1" | "puller-2";

type Act =
  | { readonly op: "post_bounty" }
  | { readonly op: "submit_offer"; readonly puller: PullerId }
  | { readonly op: "accept_offer"; readonly puller: PullerId }
  | { readonly op: "start_checkout" }
  | { readonly op: "webhook_checkout_completed" }
  | { readonly op: "webhook_checkout_expired" }
  | { readonly op: "mark_pulled"; readonly puller: PullerId }
  | { readonly op: "mark_shipped"; readonly puller: PullerId }
  | { readonly op: "confirm_delivery" }
  | { readonly op: "cancel_bounty" }
  | { readonly op: "release_payout"; readonly actor: "buyer" | "puller-1" }
  | { readonly op: "webhook_charge_refunded" }
  | { readonly op: "webhook_dispute_created" };

interface Reply {
  readonly op: Act["op"];
  readonly ok: boolean;
  readonly detail: string;
}

interface BountySnapRow {
  readonly status: BountyStatus;
  readonly escrowStatus: EscrowStatus;
  readonly paymentIntentId: string | null;
  readonly transferId: string | null;
  readonly claimedBy: string | null;
  readonly acceptedOffers: number;
  readonly pendingPullers: readonly PullerId[];
}

interface Snap {
  readonly bounty: BountySnapRow | null;
  readonly transferCalls: readonly string[];
  readonly refundCalls: readonly string[];
  readonly checkoutCalls: number;
  readonly openSessions: number;
  readonly fundedEver: boolean;
}

interface State {
  everCompleted: boolean;
  everCancelled: boolean;
  everPayoutReleased: boolean;
  everRefunded: boolean;
}

interface StripeTransfer {
  readonly id: string;
  readonly amount: number;
  readonly destination: string | null;
  readonly transfer_group: string | null;
  readonly reversed: boolean;
}

interface StripeSession {
  readonly id: string;
  readonly created: number;
  readonly metadata: { readonly jyi_bounty_id: string | null };
  readonly url: string;
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  payment_intent: string | null;
}

interface BountyHarness {
  readonly sql: SqlClient.SqlClient;
  readonly sched: EffectHostScheduler;
  readonly connect: BountyStripeConnect;
  bountyId: string | null;
  paymentIntentId: string | null;
  readonly offersByPuller: Map<PullerId, string>;
  readonly transferCalls: string[];
  readonly transfers: StripeTransfer[];
  readonly refundCalls: string[];
  readonly sessions: StripeSession[];
  checkoutCalls: number;
  fundedEver: boolean;
  transferSeq: number;
  refundSeq: number;
  checkoutSeq: number;
}

let sharedRt: ManagedRuntime.ManagedRuntime<SqlClient.SqlClient, unknown> | null = null;
let sharedSql: SqlClient.SqlClient | null = null;
let schemaReady = false;
let activeHarness: BountyHarness | null = null;
let originalFetch: typeof globalThis.fetch | null = null;

function signWebhook(payload: string, nowMs: number): string {
  const ts = Math.floor(nowMs / 1000);
  const digest = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${payload}`).digest("hex");

  return `t=${ts},v1=${digest}`;
}

async function handleStripeRequest(url: URL, init?: RequestInit): Promise<Response> {
  const h = activeHarness;

  if (!h) return new Response("no harness", { status: 500 });

  // Yield a microtask so concurrent fibers can interleave across Stripe HTTP calls.
  await Promise.resolve();

  const path = url.pathname.replace(/^\/v1\//u, "");

  if (path === "checkout/sessions" && init?.method !== "POST")
    return Response.json({ data: h.sessions, has_more: false });

  const expiring = h.sessions.find(({ id }) => path === `checkout/sessions/${id}/expire`);

  if (expiring) {
    if (expiring.status !== "open")
      return Response.json({ error: { message: "Not open" } }, { status: 400 });

    expiring.status = "expired";

    return Response.json(expiring);
  }

  if (path === "checkout/sessions") {
    const fields = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
    h.checkoutSeq += 1;
    h.checkoutCalls += 1;
    const id = `cs_test_tear_${h.checkoutSeq}`;

    const session: StripeSession = {
      id,
      created: h.checkoutSeq,
      metadata: { jyi_bounty_id: fields.get("metadata[jyi_bounty_id]") },
      url: `https://checkout.stripe.com/c/pay/${id}`,
      status: "open",
      payment_status: "unpaid",
      payment_intent: null,
    };

    h.sessions.push(session);

    return Response.json(session);
  }

  if (path.startsWith("payment_intents/")) {
    const pi = path.slice("payment_intents/".length);

    return Response.json({
      id: pi,
      latest_charge: {
        id: `ch_for_${pi}`,
        amount: 23_500,
        amount_refunded: 0,
        disputed: false,
        refunds: {
          data: h.refundCalls.map((id) => ({ id, amount: 23_500, status: "succeeded" })),
        },
      },
    });
  }

  if (path === "transfers" && init?.method !== "POST") {
    const group = url.searchParams.get("transfer_group");

    return Response.json({ data: h.transfers.filter((sent) => sent.transfer_group === group) });
  }

  if (path === "transfers") {
    const fields = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
    h.transferSeq += 1;
    const id = `tr_tear_${h.transferSeq}`;
    h.transferCalls.push(id);

    const transfer = {
      id,
      amount: Number(fields.get("amount")),
      destination: fields.get("destination"),
      transfer_group: fields.get("transfer_group"),
      reversed: false,
    };

    h.transfers.push(transfer);

    return Response.json(transfer);
  }

  if (path === "refunds") {
    h.refundSeq += 1;
    const id = `re_tear_${h.refundSeq}`;
    h.refundCalls.push(id);

    return Response.json({ id });
  }

  if (path.startsWith("accounts/")) {
    const acct = path.slice("accounts/".length);

    return Response.json({
      id: acct,
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
    });
  }

  return new Response(JSON.stringify({ error: { message: `Unhandled path ${path}` } }), {
    status: 404,
  });
}

function installStripeFetch() {
  if (!originalFetch) originalFetch = globalThis.fetch;

  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "api.stripe.com") {
        return handleStripeRequest(url, init);
      }

      return Promise.resolve(new Response("{}", { status: 200 }));
    },
    { preconnect: originalFetch.preconnect },
  );
}

async function getSql(): Promise<SqlClient.SqlClient> {
  if (!sharedRt) {
    sharedRt = ManagedRuntime.make(PgliteClient.layer());
  }

  if (!sharedSql) {
    sharedSql = await sharedRt.runPromise(SqlClient.SqlClient);
  }

  if (!schemaReady) {
    await sharedRt.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        yield* createSearch;
        yield* createAuth;
        yield* createBountyBoard;
      }),
    );
    schemaReady = true;
  }

  return sharedSql;
}

function runActionEffect(
  h: BountyHarness,
  action: Act,
): Effect.Effect<Reply, never, SqlClient.SqlClient> {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    if (action.op === "post_bounty") {
      if (h.bountyId !== null) return { op: action.op, ok: false, detail: "already_exists" };

      const res = yield* executeBountyCommand(
        BUYER,
        {
          action: "create_bounty",
          partName: "Adaptive LED Headlight",
          yearMin: 2016,
          yearMax: 2018,
          make: "BMW",
          model: "330i",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 20_000,
          shippingCents: 3_500,
        },
        stubZip,
      );

      if (res.ok) h.bountyId = res.id;

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    const bountyId = h.bountyId;

    if (!bountyId) return { op: action.op, ok: false, detail: "no_bounty" };

    if (action.op === "submit_offer") {
      const puller = action.puller === "puller-1" ? PULLER_1 : PULLER_2;

      const res = yield* executeBountyCommand(
        puller,
        {
          action: "submit_offer",
          bountyId,
          offerCents: action.puller === "puller-1" ? 19_000 : 18_000,
          shippingCents: 3_500,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        stubZip,
      );

      if (res.ok) {
        const [offer] = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ id: Schema.String })),
        )(
          yield* sql`SELECT id::text AS id FROM bounties.offer
            WHERE bounty_id = ${bountyId}::uuid AND puller_user_id = ${puller.id}`,
        ).pipe(Effect.orElseSucceed(() => []));

        if (offer) h.offersByPuller.set(action.puller, offer.id);
      }

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "accept_offer") {
      const offerId = h.offersByPuller.get(action.puller);

      if (!offerId) return { op: action.op, ok: false, detail: "no_offer" };

      const res = yield* executeBountyCommand(
        BUYER,
        { action: "accept_offer", bountyId, offerId },
        stubZip,
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "start_checkout") {
      const checkout = yield* openEscrowCheckout(
        h.connect,
        BUYER,
        bountyId,
        "https://junkyardindex.com",
      ).pipe(Effect.result);

      return {
        op: action.op,
        ok: Result.isSuccess(checkout),
        detail: Result.isSuccess(checkout) ? checkout.success.url : String(checkout.failure),
      };
    }

    if (action.op === "webhook_checkout_completed") {
      const pi = h.paymentIntentId ?? "pi_tear_bounty_1";
      h.paymentIntentId = pi;

      const paying = h.sessions.find(({ status }) => status === "open");

      if (paying)
        Object.assign(paying, { status: "complete", payment_status: "paid", payment_intent: pi });

      const payload = JSON.stringify({
        type: "checkout.session.completed",
        livemode: false,
        data: {
          object: {
            payment_status: "paid",
            payment_intent: pi,
            metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: bountyId },
          },
        },
      });

      const nowMs = yield* Clock.currentTimeMillis;

      const status = yield* receiveBountyStripeWebhook(
        new TextEncoder().encode(payload).buffer,
        signWebhook(payload, nowMs),
      );

      const [row] = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            escrow_status: Schema.String,
            stripe_payment_intent_id: Schema.NullOr(Schema.String),
          }),
        ),
      )(
        yield* sql`SELECT escrow_status, stripe_payment_intent_id FROM bounties.bounty WHERE id = ${bountyId}::uuid`,
      ).pipe(Effect.orElseSucceed(() => []));

      if (
        row &&
        row.stripe_payment_intent_id !== null &&
        (row.escrow_status === "funded_held" ||
          row.escrow_status === "ready_for_payout" ||
          row.escrow_status === "payout_released")
      ) {
        h.fundedEver = true;
      }

      return { op: action.op, ok: status === 200, detail: String(status) };
    }

    if (action.op === "webhook_checkout_expired") {
      for (const session of h.sessions) if (session.status === "open") session.status = "expired";

      const payload = JSON.stringify({
        type: "checkout.session.expired",
        livemode: false,
        data: {
          object: {
            metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: bountyId },
          },
        },
      });

      const nowMs = yield* Clock.currentTimeMillis;

      const status = yield* receiveBountyStripeWebhook(
        new TextEncoder().encode(payload).buffer,
        signWebhook(payload, nowMs),
      );

      return { op: action.op, ok: status === 200, detail: String(status) };
    }

    if (action.op === "mark_pulled") {
      const puller = action.puller === "puller-1" ? PULLER_1 : PULLER_2;

      const res = yield* executeBountyCommand(
        puller,
        {
          action: "submit_proof",
          bountyId,
          proofPhotoUrl: SAMPLE_PROOF,
          proofNotes: "Pulled clean",
        },
        stubZip,
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "mark_shipped") {
      const puller = action.puller === "puller-1" ? PULLER_1 : PULLER_2;

      const res = yield* executeBountyCommand(
        puller,
        {
          action: "submit_tracking",
          bountyId,
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        },
        stubZip,
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "confirm_delivery") {
      const res = yield* executeBountyCommand(
        BUYER,
        { action: "confirm_delivery", bountyId },
        stubZip,
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "cancel_bounty") {
      const res = yield* executeBountyCommand(
        BUYER,
        { action: "cancel_bounty", bountyId },
        stubZip,
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.status : res.message };
    }

    if (action.op === "release_payout") {
      const requester = action.actor === "buyer" ? BUYER.id : PULLER_1.id;

      const res = yield* executePayoutTransfer(h.connect, bountyId, requester).pipe(
        Effect.catch(() =>
          Effect.succeed({ ok: false as const, status: 503 as const, message: "error" }),
        ),
      );

      return { op: action.op, ok: res.ok, detail: res.ok ? res.transferId : res.message };
    }

    if (action.op === "webhook_charge_refunded") {
      if (!h.paymentIntentId) return { op: action.op, ok: false, detail: "no_pi" };

      const payload = JSON.stringify({
        type: "charge.refunded",
        livemode: false,
        data: {
          object: {
            payment_intent: h.paymentIntentId,
            refunded: true,
          },
        },
      });

      const nowMs = yield* Clock.currentTimeMillis;

      const status = yield* receiveBountyStripeWebhook(
        new TextEncoder().encode(payload).buffer,
        signWebhook(payload, nowMs),
      );

      return { op: action.op, ok: status === 200, detail: String(status) };
    }

    // webhook_dispute_created
    const payload = JSON.stringify({
      type: "charge.dispute.created",
      livemode: false,
      data: {
        object: {
          payment_intent: h.paymentIntentId ?? "pi_tear_none",
        },
      },
    });

    const nowMs = yield* Clock.currentTimeMillis;

    const status = yield* receiveBountyStripeWebhook(
      new TextEncoder().encode(payload).buffer,
      signWebhook(payload, nowMs),
    );

    return { op: action.op, ok: status === 200, detail: String(status) };
  }).pipe(
    Effect.provide(STRIPE_CONFIG_LAYER),
    Effect.catch(() => Effect.succeed({ op: action.op, ok: false, detail: "sql_error" })),
  );
}

function executeAct(h: BountyHarness, action: Act): Promise<Reply> {
  return h.sched.run(
    runActionEffect(h, action).pipe(Effect.provideService(SqlClient.SqlClient, h.sql)),
    { label: action.op },
  );
}

const bountyHost = host<BountyHarness, Act, Reply, Snap>({
  async open(ctx) {
    installStripeFetch();
    const sql = await getSql();
    const sched = new EffectHostScheduler({ seed: ctx.seed, maxOpsBeforeYield: 4 });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* sql`TRUNCATE bounties.offer, bounties.bounty, bounties.puller_profile, auth."user" CASCADE`;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES
            (${BUYER.id}, 'Rob Buyer', ${BUYER.email}, true, now(), now()),
            (${PULLER_1.id}, 'Sam Puller', ${PULLER_1.email}, true, now(), now()),
            (${PULLER_2.id}, 'Alex Puller', ${PULLER_2.email}, true, now(), now())`;

        yield* sql`INSERT INTO bounties.puller_profile
          (user_id, display_name, home_zip, metro_area, state_abbr, frequent_yards, can_ship)
          VALUES
            (${PULLER_1.id}, 'Sam Puller', '78701', 'Austin, TX', 'TX', 'Wrench-A-Part Austin', true),
            (${PULLER_2.id}, 'Alex Puller', '78701', 'Austin, TX', 'TX', 'Wrench-A-Part Austin', true)`;

        yield* savePullerStripeAccount(PULLER_1.id, "acct_1TearPullerOne", "enabled");
        yield* savePullerStripeAccount(PULLER_2.id, "acct_1TearPullerTwo", "enabled");
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );

    const connect: BountyStripeConnect = {
      token: Redacted.make(STRIPE_SECRET),
      webhookSecret: Redacted.make(WEBHOOK_SECRET),
      live: false,
      enabled: true,
      transport: handleStripeRequest,
    };

    const harness: BountyHarness = {
      sql,
      sched,
      connect,
      bountyId: null,
      paymentIntentId: null,
      offersByPuller: new Map(),
      transferCalls: [],
      transfers: [],
      refundCalls: [],
      sessions: [],
      checkoutCalls: 0,
      fundedEver: false,
      transferSeq: 0,
      refundSeq: 0,
      checkoutSeq: 0,
    };

    activeHarness = harness;

    return harness;
  },
  scheduler: (h) => h.sched,
  close(h) {
    h.sched.teardown();
    activeHarness = null;
  },
  act: executeAct,
  round: (h, actions) => Promise.all(actions.map((a) => executeAct(h, a))),
  async observe(h): Promise<Snap> {
    if (!h.bountyId) {
      return {
        bounty: null,
        transferCalls: [...h.transferCalls],
        refundCalls: [...h.refundCalls],
        checkoutCalls: h.checkoutCalls,
        openSessions: 0,
        fundedEver: h.fundedEver,
      };
    }

    const bountyId = h.bountyId;

    const bounty = await Effect.runPromise(
      Effect.gen(function* () {
        const [row] = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              id: Schema.String,
              status: Schema.Literals([
                "open",
                "claimed",
                "pulled",
                "shipped",
                "completed",
                "cancelled",
              ]),
              escrow_status: Schema.Literals([
                "unfunded",
                "checkout_pending",
                "funded_held",
                "ready_for_payout",
                "payout_released",
                "refunded",
              ]),
              stripe_payment_intent_id: Schema.NullOr(Schema.String),
              stripe_transfer_id: Schema.NullOr(Schema.String),
              claimed_by_user_id: Schema.NullOr(Schema.String),
            }),
          ),
        )(
          yield* h.sql`SELECT id::text AS id, status, escrow_status,
            stripe_payment_intent_id, stripe_transfer_id, claimed_by_user_id
            FROM bounties.bounty WHERE id = ${bountyId}::uuid`,
        );

        if (!row) return null;

        const offers = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              puller_user_id: Schema.Literals(["puller-1", "puller-2"]),
              status: Schema.Literals(["pending", "accepted", "declined", "withdrawn"]),
            }),
          ),
        )(
          yield* h.sql`SELECT puller_user_id, status FROM bounties.offer WHERE bounty_id = ${bountyId}::uuid`,
        );

        const acceptedOffers = offers.filter((o) => o.status === "accepted").length;

        const pendingPullers: PullerId[] = [];

        for (const offer of offers) {
          if (offer.status === "pending") pendingPullers.push(offer.puller_user_id);
        }

        return {
          status: row.status,
          escrowStatus: row.escrow_status,
          paymentIntentId: row.stripe_payment_intent_id,
          transferId: row.stripe_transfer_id,
          claimedBy: row.claimed_by_user_id,
          acceptedOffers,
          pendingPullers,
        };
      }),
    );

    return {
      bounty,
      transferCalls: [...h.transferCalls],
      refundCalls: [...h.refundCalls],
      checkoutCalls: h.checkoutCalls,
      openSessions: h.sessions.filter(({ status }) => status === "open").length,
      fundedEver: h.fundedEver,
    };
  },
});

export default test<Act, State, { bounties: typeof bountyHost }>({
  id: "bounties-escrow-state-machine",
  maxSteps: 18,
  concurrency: 2,
  hosts: { bounties: bountyHost },
  state: () => ({
    everCompleted: false,
    everCancelled: false,
    everPayoutReleased: false,
    everRefunded: false,
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.bounties;
    const b = snap.bounty;

    if (!b) return [choice<Act>({ op: "post_bounty" }, 5)];

    const out: Choice<Act>[] = [choice<Act>({ op: "webhook_dispute_created" }, 1)];

    if (b.status === "open") {
      out.push(choice<Act>({ op: "submit_offer", puller: "puller-1" }, 6));
      out.push(choice<Act>({ op: "submit_offer", puller: "puller-2" }, 6));
      out.push(choice<Act>({ op: "cancel_bounty" }, 1));

      for (const puller of b.pendingPullers) {
        out.push(choice<Act>({ op: "accept_offer", puller }, 8));
      }
    }

    if (b.status === "claimed") {
      if (b.escrowStatus === "unfunded") {
        out.push(choice<Act>({ op: "start_checkout" }, 10));
      } else {
        out.push(choice<Act>({ op: "start_checkout" }, 2));
      }

      if (b.claimedBy === "puller-1" || b.claimedBy === "puller-2") {
        out.push(choice<Act>({ op: "mark_pulled", puller: b.claimedBy }, 6));
      }

      out.push(choice<Act>({ op: "cancel_bounty" }, 3));
    }

    if (snap.checkoutCalls > 0) {
      out.push(
        choice<Act>(
          { op: "webhook_checkout_completed" },
          b.escrowStatus === "checkout_pending" ? 10 : 2,
        ),
      );

      if (b.escrowStatus === "checkout_pending") {
        out.push(choice<Act>({ op: "webhook_checkout_expired" }, 2));
      }
    }

    if (b.status === "pulled") {
      if (b.claimedBy === "puller-1" || b.claimedBy === "puller-2") {
        out.push(choice<Act>({ op: "mark_shipped", puller: b.claimedBy }, 6));
      }

      out.push(choice<Act>({ op: "confirm_delivery" }, 8));
      out.push(choice<Act>({ op: "cancel_bounty" }, 3));
    }

    if (b.status === "shipped") {
      out.push(choice<Act>({ op: "confirm_delivery" }, 10));
      out.push(choice<Act>({ op: "cancel_bounty" }, 3));
    }

    if (b.status === "pulled" || b.status === "shipped" || b.status === "completed") {
      out.push(choice<Act>({ op: "release_payout", actor: "buyer" }, 6));
      out.push(choice<Act>({ op: "release_payout", actor: "puller-1" }, 6));
    }

    if (b.paymentIntentId !== null) {
      out.push(choice<Act>({ op: "webhook_charge_refunded" }, 4));
    }

    return out;
  },
  act(w, a) {
    w.hosts.bounties.send(a);
  },
  reply(w) {
    const b = w.snapshots.bounties.bounty;

    if (!b) return;

    if (b.status === "completed") w.state.everCompleted = true;

    if (b.status === "cancelled") w.state.everCancelled = true;

    if (b.escrowStatus === "payout_released") w.state.everPayoutReleased = true;

    if (b.escrowStatus === "refunded") w.state.everRefunded = true;
  },
  check(w) {
    const snap = w.snapshots.bounties;
    const b = snap.bounty;

    if (!b) return;

    // 1. Never accept two offers on one bounty.
    assert(
      b.acceptedOffers <= 1,
      "at-most-one-accepted-offer",
      `accepted ${b.acceptedOffers} offers on bounty`,
    );

    // 2. Never BOTH refund AND release a Stripe transfer for the same bounty.
    assert(
      !(snap.transferCalls.length > 0 && snap.refundCalls.length > 0),
      "never-both-transfer-and-refund",
      `bounty issued both Stripe transfer(s) ${JSON.stringify(snap.transferCalls)} and refund(s) ${JSON.stringify(snap.refundCalls)}`,
    );

    // 3. Never issue more than one Stripe transfer for the same bounty.
    assert(
      snap.transferCalls.length <= 1,
      "at-most-one-stripe-transfer",
      `bounty issued ${snap.transferCalls.length} Stripe transfers: ${JSON.stringify(snap.transferCalls)}`,
    );

    // 4. Never release payout without funded escrow.
    if (snap.transferCalls.length > 0 || b.escrowStatus === "payout_released") {
      assert(
        snap.fundedEver && b.paymentIntentId !== null,
        "payout-requires-funded-escrow",
        `payout released without funded escrow (fundedEver=${snap.fundedEver}, pi=${b.paymentIntentId})`,
      );
      w.collect("payout-released");
    }

    // 5. Never have a Stripe transfer recorded while escrow_status is refunded (or vice versa).
    if (snap.transferCalls.length > 0) {
      assert(
        b.escrowStatus === "payout_released",
        "transfer-matches-payout-released",
        `Stripe transfer issued (${JSON.stringify(snap.transferCalls)}) but DB escrow_status=${b.escrowStatus}`,
      );
    }

    // 6. Cancelled bounty must NEVER transition into funded_held or payout_released.
    if (b.status === "cancelled") {
      assert(
        b.escrowStatus !== "funded_held" &&
          b.escrowStatus !== "ready_for_payout" &&
          b.escrowStatus !== "payout_released",
        "cancelled-bounty-never-holds-or-releases-funds",
        `cancelled bounty has escrow_status=${b.escrowStatus}`,
      );
      w.collect("cancelled");
    }

    // 7. A buyer never has two payment pages that both work.
    assert(
      snap.openSessions <= 1,
      "at-most-one-open-checkout",
      `bounty has ${snap.openSessions} open checkout sessions`,
    );

    // 8. Terminal states never regress.
    if (w.state.everCompleted) {
      assert(b.status === "completed", "completed-never-regresses", `regressed to ${b.status}`);
    }

    if (w.state.everCancelled) {
      assert(b.status === "cancelled", "cancelled-never-regresses", `regressed to ${b.status}`);
    }

    if (w.state.everPayoutReleased) {
      assert(
        b.escrowStatus === "payout_released",
        "payout-released-never-regresses",
        `regressed to ${b.escrowStatus}`,
      );
    }

    if (w.state.everRefunded) {
      assert(
        b.escrowStatus === "refunded",
        "refunded-never-regresses",
        `regressed to ${b.escrowStatus}`,
      );
      w.collect("refunded");
    }

    if (b.escrowStatus === "funded_held") w.collect("funded");
  },
});
