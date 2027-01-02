import { createYardPoints } from "@junkyard-index/search/yard-point";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createHmac } from "node:crypto";
import { Clock, ConfigProvider, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import {
  executeBountyCommand,
  executePayoutTransfer,
  openEscrowCheckout,
  receiveBountyStripeWebhook,
  retryOwedBountyRefunds,
  settleStaleCheckouts,
} from "./service.ts";
import { savePullerStripeAccount } from "./escrow-store.ts";
import { canUploadProofPhoto } from "./store.ts";
import { bountyStripeConnectKey, bountyStripeConnectSettings } from "./stripe-connect.ts";

const WEBHOOK_SECRET = "whsec_money_test";
const BUYER = { id: "buyer-1", email: "buyer@example.invalid" } as const;
const BOUNTY = "11111111-1111-4111-8111-111111111111";
const PAYMENT = "pi_money_1";
const AMOUNT = 23_500;
const NET = 20_500;
const PULLER_ACCOUNT = "acct_1MoneyPuller";
const START = Date.parse("2026-12-01T10:05:00Z");
const HOUR = 3_600_000;

type Fault =
  | "refused"
  | "forbidden"
  | "still_running"
  | "server_error"
  | "lost_request"
  | "lost_reply";

interface Session {
  readonly id: string;
  readonly created: number;
  readonly url: string;
  readonly metadata: { readonly jyi_bounty_id: string | null };
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  payment_intent: string | null;
}

interface Refund {
  readonly id: string;
  readonly amount: number;
  status: "succeeded" | "failed" | "canceled";
  failure_reason?: string;
  readonly metadata: { readonly jyi_bounty_id?: string };
}

interface Account {
  readonly id: string;
  readonly details_submitted: boolean;
  payouts_enabled: boolean;
  readonly capabilities: { transfers: "active" | "inactive" };
  readonly requirements: { disabled_reason: string | null };
}

interface StoredReply {
  readonly status: number;
  readonly replayed?: boolean;
  readonly body: unknown;
}

const stripeError = (status: number, code: string, message: string): StoredReply => ({
  status,
  body: { error: { code, message } },
});

const faultReplies = new Map<Fault, StoredReply>([
  ["refused", stripeError(400, "balance_insufficient", "Insufficient funds")],
  ["forbidden", stripeError(403, "more_permissions_required", "The key lacks a permission")],
  ["still_running", stripeError(409, "idempotency_key_in_use", "The first request still runs")],
  ["server_error", stripeError(500, "api_error", "Stripe had a problem")],
]);

// Follows the parts of Stripe the escrow code depends on: a key replays its first answer (failures
// included) and refuses a different body, a charge can never be refunded past its amount, and a
// checkout session can only be expired while it is open.
class FakeStripe {
  readonly charge = { id: "ch_money_1", amount: AMOUNT, refunded: 0, disputed: false };
  readonly account: Account = {
    id: PULLER_ACCOUNT,
    details_submitted: true,
    payouts_enabled: true,
    capabilities: { transfers: "active" },
    requirements: { disabled_reason: null },
  };
  readonly disputes: { readonly status: string }[] = [];
  readonly alerts: unknown[] = [];
  readonly refunds: Refund[] = [];
  readonly transfers: {
    readonly id: string;
    readonly amount: number;
    readonly destination: string | null;
    readonly transfer_group: string | null;
    readonly source: string | null;
    readonly reversed: boolean;
  }[] = [];
  readonly sessions: Session[] = [];
  readonly hooks = new Map<string, () => Promise<void>>();
  readonly afterHooks = new Map<string, () => Promise<void>>();
  readonly posts: string[] = [];
  readonly faults: { readonly path: string; readonly fault: Fault }[] = [];
  readonly keys = new Map<string, { readonly body: string; readonly reply: StoredReply }>();

  failNext(path: string, fault: Fault, count = 1) {
    for (let i = 0; i < count; i += 1) this.faults.push({ path, fault });
  }

  async handle(url: URL, init?: RequestInit): Promise<Response> {
    await Promise.resolve();
    const path = url.pathname.replace("/v1/", "");
    const call = `${init?.method ?? "GET"} ${path}`;
    const at = this.faults.findIndex((entry) => call.startsWith(entry.path));
    const fault = at === -1 ? undefined : this.faults.splice(at, 1)[0]?.fault;

    const hook = this.hooks.get(call);
    this.hooks.delete(call);
    await hook?.();

    if (fault === "lost_request") throw new Error("connection reset before Stripe answered");

    const reply = this.keyed(path, url, init, fault);

    // Runs after Stripe answered and before the caller hears it. The reply is already fixed.
    const answered = Response.json(reply.body, {
      status: reply.status,
      headers: reply.replayed ? { "idempotent-replayed": "true" } : {},
    });

    const afterHook = this.afterHooks.get(call);
    this.afterHooks.delete(call);
    await afterHook?.();

    if (fault === "lost_reply") throw new Error("connection reset after Stripe answered");

    return answered;
  }

  private keyed(path: string, url: URL, init: RequestInit | undefined, fault: Fault | undefined) {
    const fields = init?.body instanceof URLSearchParams ? init.body : null;
    const body = fields?.toString() ?? "";
    const key = new Headers(init?.headers).get("idempotency-key");
    const known = key === null ? undefined : this.keys.get(key);

    if (known) {
      return known.body === body
        ? { ...known.reply, replayed: true }
        : stripeError(400, "idempotency_error", "Keys can only be used with the same parameters");
    }

    if (init?.method === "POST") this.posts.push(path);

    const reply = (fault && faultReplies.get(fault)) ?? this.answer(path, url, fields);

    // Stripe stores no answer for a key whose first request still runs.
    if (key !== null && reply.status !== 409) this.keys.set(key, { body, reply });

    return reply;
  }

  private answer(path: string, url: URL, fields: URLSearchParams | null): StoredReply {
    if (path === `accounts/${PULLER_ACCOUNT}`) return { status: 200, body: this.account };

    if (path === `payment_intents/${PAYMENT}`) {
      const { id, amount, refunded, disputed } = this.charge;

      return {
        status: 200,
        body: {
          id: PAYMENT,
          latest_charge: {
            id,
            amount,
            amount_refunded: refunded,
            disputed,
            refunds: { data: this.refunds.toReversed() },
          },
        },
      };
    }

    if (path === "disputes") return { status: 200, body: { data: this.disputes } };

    if (path === "transfers" && fields) {
      const transfer = {
        id: `tr_money_${this.transfers.length + 1}`,
        amount: Number(fields.get("amount")),
        destination: fields.get("destination"),
        transfer_group: fields.get("transfer_group"),
        source: fields.get("source_transaction"),
        reversed: false,
      };

      this.transfers.push(transfer);

      return { status: 200, body: transfer };
    }

    if (path === "transfers") {
      const group = url.searchParams.get("transfer_group");

      return {
        status: 200,
        body: { data: this.transfers.filter((transfer) => transfer.transfer_group === group) },
      };
    }

    if (path === "refunds") {
      if (this.charge.refunded >= this.charge.amount)
        return stripeError(400, "charge_already_refunded", "Charge has already been refunded.");

      // With no amount, Stripe refunds what is left of the charge.
      const refund = this.refund(
        this.charge.amount - this.charge.refunded,
        fields?.get("metadata[jyi_bounty_id]"),
      );

      this.charge.refunded = this.charge.amount;

      return { status: 200, body: { ...refund } };
    }

    if (path === "checkout/sessions" && fields)
      return { status: 200, body: this.openSession(fields.get("metadata[jyi_bounty_id]")) };

    if (path === "checkout/sessions") return { status: 200, body: this.listSessions(url) };

    const expiring = this.sessions.find(({ id }) => path === `checkout/sessions/${id}/expire`);

    if (expiring) {
      if (expiring.status !== "open")
        return stripeError(400, "invalid_request", `This session is ${expiring.status}.`);

      expiring.status = "expired";

      return { status: 200, body: expiring };
    }

    return stripeError(404, "resource_missing", `Unhandled path ${path}`);
  }

  refund(amount: number, bountyId?: string | null) {
    const refund: Refund = {
      id: `re_money_${this.refunds.length + 1}`,
      amount,
      status: "succeeded",
      metadata: bountyId ? { jyi_bounty_id: bountyId } : {},
    };

    this.refunds.push(refund);

    return refund;
  }

  openSession(bountyId: string | null) {
    const id = `cs_test_money_${this.sessions.length + 1}`;

    const session: Session = {
      id,
      created: Math.floor(Date.now() / 1000) + this.sessions.length,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      metadata: { jyi_bounty_id: bountyId },
      status: "open",
      payment_status: "unpaid",
      payment_intent: null,
    };

    this.sessions.push(session);

    return session;
  }

  private listSessions(url: URL) {
    const since = Number(url.searchParams.get("created[gte]"));
    const after = url.searchParams.get("starting_after");
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const newest = this.sessions.filter(({ created }) => created >= since).toReversed();
    const start = after === null ? 0 : newest.findIndex(({ id }) => id === after) + 1;

    return {
      data: newest
        .slice(start, start + limit)
        .map((session) => (session.status === "open" ? session : { ...session, url: null })),
      has_more: newest.length > start + limit,
    };
  }
}

let stripe = new FakeStripe();
const realFetch = globalThis.fetch;

beforeEach(() => {
  stripe = new FakeStripe();
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "api.stripe.com") return stripe.handle(url, init);

      if (url.hostname === "ops.example.invalid") {
        stripe.alerts.push(JSON.parse(String(init?.body)));

        return Promise.resolve(new Response());
      }

      return Promise.reject(new Error(`Unexpected request to ${url.hostname}`));
    },
    { preconnect: realFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const stripeSettings = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/hook",
    JUNKYARD_OPS_WEBHOOK_SECRET: "ops_money_test",
    [bountyStripeConnectKey]: JSON.stringify({
      secretKey: "sk_test_money",
      webhookSecret: WEBHOOK_SECRET,
      enabled: true,
    }),
  }),
);

const Escrow = Schema.Struct({
  status: Schema.String,
  escrow_status: Schema.String,
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
  stripe_transfer_id: Schema.NullOr(Schema.String),
});

const readEscrow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.NonEmptyArray(Escrow))(
    yield* sql`SELECT status, escrow_status, stripe_payment_intent_id, stripe_transfer_id
      FROM bounties.bounty WHERE id = ${BOUNTY}::uuid`,
  );

  return row;
});

const seedBounty = Effect.fnUntraced(function* (
  status: "claimed" | "pulled" | "shipped" | "cancelled" | "completed",
  escrowStatus: "unfunded" | "checkout_pending" | "funded_held" | "ready_for_payout",
  paymentIntentId: string | null,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO bounties.bounty
    (id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
     destination_zip, bounty_cents, shipping_cents, platform_fee_cents, escrow_status,
     stripe_payment_intent_id, claimed_by_user_id, claimed_by_name)
    VALUES (${BOUNTY}::uuid, ${BUYER.id}, 'Rob B.', ${status}, 'Headlight', 2016, 2018, 'BMW',
      '330i', '78701', 20000, 3500, 3000, ${escrowStatus}, ${paymentIntentId}, 'puller-1', 'Sam P.')`;
});

interface WebhookObject {
  readonly id?: string;
  readonly status?: string;
  readonly failure_reason?: string;
  readonly payment_intent?: string;
  readonly payment_status?: "paid";
  readonly refunded?: boolean;
  readonly amount_refunded?: number;
  readonly metadata?: { readonly jyi_flow?: "bounty_escrow"; readonly jyi_bounty_id?: string };
}

const webhook = Effect.fnUntraced(function* (type: string, object: WebhookObject) {
  const now = yield* Clock.currentTimeMillis;
  const payload = JSON.stringify({ type, livemode: false, data: { object } });
  const seconds = Math.floor(now / 1000);

  const digest = createHmac("sha256", WEBHOOK_SECRET).update(`${seconds}.${payload}`).digest("hex");

  return yield* receiveBountyStripeWebhook(
    new TextEncoder().encode(payload).buffer,
    `t=${seconds},v1=${digest}`,
  );
});

const checkoutPaid = webhook("checkout.session.completed", {
  payment_status: "paid",
  payment_intent: PAYMENT,
  metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: BOUNTY },
});

const checkoutExpired = webhook("checkout.session.expired", {
  metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: BOUNTY },
});

const chargeRefunded = webhook("charge.refunded", {
  payment_intent: PAYMENT,
  refunded: true,
  amount_refunded: AMOUNT,
});

// Stripe sends charge.refunded for partial refunds too, with refunded still false.
const refundPartOfCharge = (cents: number) =>
  Effect.suspend(() => {
    stripe.charge.refunded = cents;

    return webhook("charge.refunded", {
      payment_intent: PAYMENT,
      refunded: false,
      amount_refunded: cents,
    });
  });

// The bank can send a refund back days after Stripe accepted it. Stripe does not say whether the charge
// still counts as refunded then, so the tests cover both.
const returnRefund = Effect.fnUntraced(function* (
  type: "refund.failed" | "refund.updated",
  status: "failed" | "canceled",
  chargeStillRefunded: boolean,
) {
  const refund = stripe.refunds.at(-1);

  if (!refund) return yield* Effect.die("There is no refund to send back");

  Object.assign(refund, { status, failure_reason: "expired_or_canceled_card" });

  if (!chargeStillRefunded) stripe.charge.refunded = 0;

  return yield* webhook(type, {
    id: refund.id,
    payment_intent: PAYMENT,
    status,
    failure_reason: "expired_or_canceled_card",
    metadata: refund.metadata,
  });
});

const cancel = executeBountyCommand(BUYER, { action: "cancel_bounty", bountyId: BOUNTY });

const release = Effect.gen(function* () {
  const connect = yield* bountyStripeConnectSettings;

  if (!connect) return yield* Effect.die("Stripe Connect settings are missing");

  return yield* executePayoutTransfer(connect, BOUNTY, "puller-1");
}).pipe(Effect.orElseSucceed(() => ({ ok: false as const, status: 503 as const })));

const startCheckout = Effect.gen(function* () {
  const connect = yield* bountyStripeConnectSettings;

  if (!connect) return yield* Effect.die("Stripe Connect settings are missing");

  return yield* openEscrowCheckout(connect, BUYER, BOUNTY, "https://junkyardindex.com");
}).pipe(
  Effect.catchTag("BountyProblem", ({ status }) => Effect.succeed({ ok: false as const, status })),
  Effect.orElseSucceed(() => ({ ok: false as const, status: 503 as const })),
);

const openSessions = () => stripe.sessions.filter(({ status }) => status === "open");

const pay = (session: Session | undefined) => {
  if (!session) throw new Error("There is no session to pay");

  Object.assign(session, {
    status: "complete",
    payment_status: "paid",
    payment_intent: PAYMENT,
  });
};

const ageClaim = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE bounties.bounty SET updated_at = now() - interval '6 minutes'`;
});

const paidOnce = Effect.gen(function* () {
  expect(yield* readEscrow).toMatchObject({
    escrow_status: "payout_released",
    stripe_transfer_id: "tr_money_1",
  });
  expect(stripe.transfers).toMatchObject([
    { amount: NET, destination: PULLER_ACCOUNT, source: stripe.charge.id },
  ]);
});

type Scenario<E> = (clock: TestClock.TestClock) => Effect.Effect<void, E, SqlClient.SqlClient>;

const run = <E>(scenario: Scenario<E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${BUYER.id}, 'Rob Buyer', ${BUYER.email}, true, now(), now()),
          ('puller-1', 'Sam Puller', 'puller@example.invalid', true, now(), now())`;

      yield* sql`INSERT INTO bounties.puller_profile
        (user_id, display_name, home_zip, metro_area, frequent_yards)
        VALUES ('puller-1', 'Sam P.', '78701', 'Austin, TX', 'Wrench-A-Part Austin')`;
      yield* savePullerStripeAccount("puller-1", PULLER_ACCOUNT, "enabled");

      const clock = yield* TestClock.make();
      yield* clock.setTime(START);
      yield* scenario(clock).pipe(Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.scoped, Effect.provide([PgliteClient.layer({}), stripeSettings])),
  );

test("a cancel whose refund fails says so and refunds when repeated", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      stripe.failNext("POST refunds", "lost_request");

      expect(yield* cancel).toMatchObject({ ok: true, status: "cancelled", refund: "pending" });
      expect(yield* readEscrow).toMatchObject({
        status: "cancelled",
        escrow_status: "funded_held",
      });

      expect(yield* cancel).toMatchObject({ ok: true, status: "cancelled", refund: "refunded" });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.refunds).toHaveLength(1);
    }),
  ));

test("a payment that lands after the cancel keeps failing the webhook until it is refunded", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("cancelled", "checkout_pending", null);
      stripe.failNext("POST refunds", "lost_request");

      expect(yield* checkoutPaid).toBe(500);
      expect(yield* checkoutPaid).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.refunds).toHaveLength(1);
    }),
  ));

test("the hourly retry gets past a failure Stripe stored under the first key", () =>
  run((clock) =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      stripe.failNext("POST refunds", "server_error");

      expect(yield* cancel).toMatchObject({ ok: true, refund: "pending" });
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 0 });

      yield* clock.setTime(START + HOUR);
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 1 });
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 0, refunded: 0 });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.refunds).toHaveLength(1);
    }),
  ));

test("a refund whose reply was lost is recorded later without refunding twice", () =>
  run((clock) =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      stripe.failNext("POST refunds", "lost_reply");

      expect(yield* cancel).toMatchObject({ ok: true, refund: "pending" });
      expect(stripe.refunds).toHaveLength(1);

      // The next hour uses a new key, so Stripe answers charge_already_refunded.
      yield* clock.setTime(START + HOUR);
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 1 });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.refunds).toHaveLength(1);
    }),
  ));

test("a late payment left unrefunded after the checkout expired is still retried", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("cancelled", "unfunded", PAYMENT);
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 1 });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("the retry never refunds a bounty that was not cancelled", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 0, refunded: 0 });
      expect(stripe.posts).toEqual([]);
    }),
  ));

test("cancelling an unpaid bounty owes nothing", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      expect(yield* cancel).toMatchObject({ ok: true, status: "cancelled", refund: "none" });
      expect(stripe.posts).toEqual([]);
    }),
  ));

test("a payout Stripe accepted but the database missed is recorded, not sent again", () =>
  run(() =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      yield* sql`ALTER TABLE bounties.bounty
        ADD CONSTRAINT no_payout CHECK (escrow_status <> 'payout_released')`;

      expect(yield* release).toMatchObject({ ok: false });
      expect((yield* readEscrow).stripe_transfer_id).toStartWith("pending:");
      yield* sql`ALTER TABLE bounties.bounty DROP CONSTRAINT no_payout`;

      expect(yield* release).toMatchObject({ ok: false, status: 409 });
      yield* ageClaim;
      // Stripe forgets keys after a day, so the key alone cannot stop a second transfer.
      stripe.keys.clear();
      expect(yield* release).toEqual({ ok: true, transferId: "tr_money_1" });
      yield* paidOnce;
    }),
  ));

test("no transfer is sent when the payment cannot be read, and the retry goes through", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("GET payment_intents/", "lost_request", 3);

      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.posts).toEqual([]);
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

test("a transfer whose reply was lost holds its claim and is found on the next release", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("POST transfers", "lost_reply");

      expect(yield* release).toMatchObject({ ok: false });
      expect(yield* release).toMatchObject({ ok: false, status: 409 });
      yield* ageClaim;
      stripe.keys.clear();
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

for (const fault of ["server_error", "lost_request"] as const)
  test(`a takeover whose transfer lookup fails (${fault}) keeps the earlier claim`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("completed", "ready_for_payout", PAYMENT);
        stripe.failNext("POST transfers", "lost_reply");
        expect(yield* release).toMatchObject({ ok: false });

        yield* ageClaim;
        stripe.failNext("GET transfers", fault, 3);
        expect(yield* release).toMatchObject({ ok: false });
        expect((yield* readEscrow).stripe_transfer_id).toStartWith("pending:");

        // The puller was paid, so a full refund must not close the bounty as refunded.
        stripe.charge.refunded = AMOUNT;
        expect(yield* chargeRefunded).toBe(500);

        yield* ageClaim;
        expect(yield* release).toEqual({ ok: true, transferId: "tr_money_1" });
        yield* paidOnce;
      }),
    ));

test("a first release whose transfer lookup fails gives its claim back", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("GET transfers", "server_error", 3);

      expect(yield* release).toMatchObject({ ok: false });
      expect((yield* readEscrow).stripe_transfer_id).toBeNull();
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

test("two releases at once send one transfer", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      const replies = yield* Effect.all([release, release], { concurrency: "unbounded" });

      expect(replies.filter((reply) => reply.ok)).toHaveLength(1);
      yield* paidOnce;
    }),
  ));

test("a release that stalls until another takes over its claim does not pay twice", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      const context = yield* Effect.context<SqlClient.SqlClient>();

      // The first release has already looked for a transfer when the second one runs to the end.
      stripe.hooks.set("GET payment_intents/" + PAYMENT, () =>
        Effect.runPromiseWith(context)(ageClaim.pipe(Effect.andThen(release), Effect.asVoid)),
      );

      expect(yield* release).toMatchObject({ ok: true, transferId: "tr_money_1" });
      yield* paidOnce;
    }),
  ));

test("a transfer Stripe refuses gives the claim back", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("POST transfers", "refused");

      expect(yield* release).toMatchObject({ ok: false });
      expect((yield* readEscrow).stripe_transfer_id).toBeNull();
    }),
  ));

const transferPosts = () => stripe.posts.filter((path) => path === "transfers").length;

test("a payout runs again after Stripe refused it, however often it was refused", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);

      stripe.failNext("POST transfers", "refused");
      expect(yield* release).toMatchObject({ ok: false });
      // The first key answers from storage, so the second refusal belongs to the next key.
      stripe.hooks.set("POST transfers", async () => stripe.failNext("POST transfers", "refused"));
      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.transfers).toEqual([]);

      // Stripe still repeats what it stored under both earlier keys.
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
      expect(yield* release).toEqual({ ok: true, transferId: "tr_money_1" });
      expect(stripe.transfers).toHaveLength(1);
    }),
  ));

for (const fault of ["server_error", "still_running", "lost_request"] as const)
  for (const refusedBefore of [false, true])
    test(`an unclear payout (${fault}, refused before: ${refusedBefore}) is repeated under the same key`, () =>
      run(() =>
        Effect.gen(function* () {
          yield* seedBounty("completed", "ready_for_payout", PAYMENT);

          if (refusedBefore) {
            stripe.failNext("POST transfers", "refused");
            expect(yield* release).toMatchObject({ ok: false });
            // The next send only learns that the first key is used up.
            stripe.hooks.set("POST transfers", async () =>
              stripe.failNext("POST transfers", fault),
            );
          } else stripe.failNext("POST transfers", fault);

          expect(yield* release).toMatchObject({ ok: false });
          expect((yield* readEscrow).stripe_transfer_id).toStartWith("pending:");
          const sent = transferPosts();
          const keys = [...stripe.keys.keys()];

          yield* ageClaim;
          const again = yield* release;

          if (fault === "server_error") {
            expect(again).toMatchObject({ ok: false });
            expect(transferPosts()).toBe(sent);
            expect([...stripe.keys.keys()]).toEqual(keys);
          } else {
            expect(again).toMatchObject({ ok: true });
            yield* paidOnce;
            expect([...stripe.keys.keys()].at(-1)).toBe(
              `jyi-bounty-transfer:${BOUNTY}${refusedBefore ? ":2" : ""}`,
            );
          }
        }),
      ));

test("a payout refused before is found, not sent again, when a later reply was lost", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("POST transfers", "refused");
      expect(yield* release).toMatchObject({ ok: false });
      stripe.hooks.set("POST transfers", async () =>
        stripe.failNext("POST transfers", "lost_reply"),
      );
      expect(yield* release).toMatchObject({ ok: false });

      yield* ageClaim;
      stripe.keys.clear();
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

const readPayoutStatus = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql`SELECT payout_status FROM bounties.puller_profile`;

  return row?.payout_status;
});

const disableAccount = () => {
  stripe.account.payouts_enabled = false;
  stripe.account.capabilities.transfers = "inactive";
  stripe.account.requirements.disabled_reason = "requirements.past_due";
};

test("a payout asks Stripe about the puller's account whatever was saved, and says when it is off", () =>
  run(() =>
    Effect.gen(function* () {
      const healthy = structuredClone(stripe.account);
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      disableAccount();

      expect(yield* release).toMatchObject({
        ok: false,
        status: 409,
        message: expect.stringContaining("Stripe is not accepting payouts"),
      });
      expect(stripe.posts).toEqual([]);
      expect((yield* readEscrow).stripe_transfer_id).toBeNull();
      expect(yield* readPayoutStatus).toBe("restricted");

      Object.assign(stripe.account, healthy);
      expect(yield* release).toMatchObject({ ok: true });
      expect(yield* readPayoutStatus).toBe("enabled");
      yield* paidOnce;
    }),
  ));

test("nothing is sent while the puller's account cannot be read", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("GET accounts/", "server_error", 3);

      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.posts).toEqual([]);
      expect((yield* readEscrow).stripe_transfer_id).toBeNull();
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

test("a payout already sent is recorded even if the account was switched off since", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("POST transfers", "lost_reply");
      expect(yield* release).toMatchObject({ ok: false });

      disableAccount();
      yield* ageClaim;
      expect(yield* release).toEqual({ ok: true, transferId: "tr_money_1" });
      yield* paidOnce;
    }),
  ));

const PROOF = {
  action: "submit_proof",
  bountyId: BOUNTY,
  proofPhotoUrl: "/api/inventory-photos/" + "0123456789abcdef".repeat(4),
} as const;

const PULLER = { id: "puller-1", email: "puller@example.invalid" } as const;

for (const escrow of ["unfunded", "checkout_pending"] as const)
  test(`proof of pull waits for the payment (${escrow})`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("claimed", escrow, null);
        expect(yield* canUploadProofPhoto("puller-1", BOUNTY)).toBe(false);
        expect(yield* executeBountyCommand(PULLER, PROOF)).toMatchObject({
          ok: false,
          status: 409,
          message: expect.stringContaining("Wait until the buyer has paid"),
        });
        expect((yield* readEscrow).status).toBe("claimed");

        expect(yield* checkoutPaid).toBe(200);
        expect(yield* canUploadProofPhoto("puller-1", BOUNTY)).toBe(true);
        expect(yield* executeBountyCommand(PULLER, PROOF)).toMatchObject({ status: "pulled" });
      }),
    ));

for (const status of ["pulled", "shipped"] as const)
  test(`a ${status} bounty nobody paid for can still be paid, and is not completed before`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty(status, "unfunded", null);

        const confirm = executeBountyCommand(BUYER, {
          action: "confirm_delivery",
          bountyId: BOUNTY,
        });

        expect(yield* confirm).toMatchObject({ ok: false, status: 409 });
        expect(yield* startCheckout).toMatchObject({ ok: true });
        pay(stripe.sessions[0]);
        expect(yield* checkoutPaid).toBe(200);
        expect(yield* readEscrow).toMatchObject({ status, escrow_status: "funded_held" });
        expect(yield* confirm).toMatchObject({ ok: true, status: "completed" });
        yield* paidOnce;
      }),
    ));

test("a pulled bounty can be cancelled while it is unpaid, and not once it is paid", () =>
  run(() =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedBounty("pulled", "funded_held", PAYMENT);
      expect(yield* cancel).toMatchObject({ ok: false, status: 409 });

      yield* sql`UPDATE bounties.bounty
        SET escrow_status = 'checkout_pending', stripe_payment_intent_id = NULL`;
      expect(yield* cancel).toMatchObject({ ok: true, status: "cancelled", refund: "none" });
      // The payment page was still open, so the buyer may pay after cancelling.
      expect(yield* checkoutPaid).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("tracking waits for the payment too", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("pulled", "unfunded", null);
      expect(
        yield* executeBountyCommand(PULLER, {
          action: "submit_tracking",
          bountyId: BOUNTY,
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        }),
      ).toMatchObject({ ok: false, status: 409 });
    }),
  ));

test("a disputed payment is not paid out, and support is told", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.charge.disputed = true;
      stripe.disputes.push({ status: "needs_response" });

      expect(yield* release).toMatchObject({
        ok: false,
        status: 409,
        message: expect.stringContaining("dispute"),
      });
      expect(stripe.posts).toEqual([]);
      expect(yield* readEscrow).toMatchObject({
        escrow_status: "ready_for_payout",
        stripe_transfer_id: null,
      });
      expect(stripe.alerts).toMatchObject([
        {
          event: "bounty.event",
          data: { action: "payout_blocked_disputed", bountyId: BOUNTY, status: "ready_for_payout" },
        },
      ]);
    }),
  ));

test("a payment whose disputes all ended in our favour is paid out", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.charge.disputed = true;
      stripe.disputes.push({ status: "warning_closed" }, { status: "won" });

      expect(yield* release).toMatchObject({ ok: true });
      expect(stripe.transfers).toHaveLength(1);
    }),
  ));

for (const [name, statuses] of [
  ["lost", ["lost"]],
  ["under review", ["under_review"]],
  ["only a question from the bank", ["warning_needs_response"]],
  ["one won and one open", ["won", "needs_response"]],
  ["one with a status we do not know", ["won", "something_new"]],
  ["nothing listed", []],
] as const) {
  test(`a disputed payment stays blocked: ${name}`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("completed", "ready_for_payout", PAYMENT);
        stripe.charge.disputed = true;
        stripe.disputes.push(...statuses.map((status) => ({ status })));

        expect(yield* release).toMatchObject({ ok: false, status: 409 });
        expect(stripe.transfers).toEqual([]);
      }),
    ));
}

for (const fault of ["server_error", "forbidden", "lost_reply"] as const) {
  test(`a dispute we cannot read (${fault}) blocks the payout, and a later try can pay`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("completed", "ready_for_payout", PAYMENT);
        stripe.charge.disputed = true;
        stripe.disputes.push({ status: "won" });
        stripe.failNext("GET disputes", fault, fault === "forbidden" ? 1 : 3);

        const refused = yield* Effect.result(release);
        expect(Result.isSuccess(refused) && refused.success.ok).toBe(false);
        expect(stripe.transfers).toEqual([]);

        expect(yield* release).toMatchObject({ ok: true });
      }),
    ));
}

for (const path of ["GET transfers", "GET payment_intents", "POST transfers"]) {
  test(`a payout Stripe refuses our key for (${path}) alerts a person`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("completed", "ready_for_payout", PAYMENT);
        stripe.failNext(path, "forbidden");

        const refused = yield* Effect.result(release);

        expect(Result.isSuccess(refused) && refused.success.ok).toBe(false);
        expect(stripe.transfers).toEqual([]);
        expect(yield* readEscrow).toMatchObject({
          escrow_status: "ready_for_payout",
          stripe_transfer_id: null,
        });
        expect(stripe.alerts).toMatchObject([
          { event: "bounty.event", data: { action: "payout_blocked_stripe_key" } },
        ]);
      }),
    ));
}

test("a reversed or unrelated transfer in the bounty's group stops the payout", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.transfers.push({
        id: "tr_reversed",
        amount: NET,
        destination: PULLER_ACCOUNT,
        transfer_group: `bounty_${BOUNTY}`,
        source: stripe.charge.id,
        reversed: true,
      });

      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.posts).toEqual([]);
      expect((yield* readEscrow).escrow_status).toBe("ready_for_payout");
    }),
  ));

test("a refund that arrives during an unfinished payout is kept and never paid out as well", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.failNext("POST transfers", "lost_request");
      expect(yield* release).toMatchObject({ ok: false });

      stripe.charge.refunded = AMOUNT;
      expect(yield* chargeRefunded).toBe(500);

      yield* ageClaim;
      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.transfers).toEqual([]);

      expect(yield* chargeRefunded).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("a partial refund that still leaves the payout keeps paying the puller in full", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);

      expect(yield* refundPartOfCharge(AMOUNT - NET)).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("ready_for_payout");
      expect(yield* release).toMatchObject({ ok: true });
      yield* paidOnce;
    }),
  ));

for (const refunded of [23_000, AMOUNT - NET + 1])
  test(`a payout is not sent once ${refunded} of ${AMOUNT} cents went back to the buyer`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("completed", "ready_for_payout", PAYMENT);

        expect(yield* refundPartOfCharge(refunded)).toBe(200);
        expect(yield* release).toMatchObject({
          ok: false,
          status: 409,
          message: expect.stringContaining("Contact support@junkyardindex.com"),
        });
        expect(stripe.posts).toEqual([]);
        expect(stripe.transfers).toEqual([]);
        expect(yield* readEscrow).toMatchObject({
          escrow_status: "ready_for_payout",
          stripe_transfer_id: null,
        });
        expect(stripe.alerts).toMatchObject([
          { data: { action: "payout_blocked_refunded", bountyId: BOUNTY } },
        ]);

        // The claim is free again, so refunding the rest still closes the bounty.
        stripe.charge.refunded = AMOUNT;
        expect(yield* chargeRefunded).toBe(200);
        expect((yield* readEscrow).escrow_status).toBe("refunded");
      }),
    ));

test("a partial refund on a cancelled bounty does not hide the rest still owed", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("cancelled", "funded_held", PAYMENT);

      expect(yield* refundPartOfCharge(500)).toBe(200);
      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 1 });
    }),
  ));

test("a full refund marks a held bounty refunded", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);

      expect(yield* chargeRefunded).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("a checkout Stripe refuses to open leaves the bounty unfunded and the next attempt works", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      stripe.failNext("POST checkout/sessions", "refused");

      expect(yield* startCheckout).toMatchObject({ ok: false });
      expect((yield* readEscrow).escrow_status).toBe("unfunded");
      expect(yield* startCheckout).toMatchObject({ ok: true });
      expect((yield* readEscrow).escrow_status).toBe("checkout_pending");
      expect(openSessions()).toHaveLength(1);
    }),
  ));

test("a failure Stripe stored for one attempt does not block the next", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      stripe.failNext("POST checkout/sessions", "server_error");

      expect(yield* startCheckout).toMatchObject({ ok: false });
      expect(yield* startCheckout).toMatchObject({ ok: true });
      expect(openSessions()).toHaveLength(1);
    }),
  ));

test("a session whose reply was lost is handed to the buyer instead of a second one", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      stripe.failNext("POST checkout/sessions", "lost_reply");

      yield* startCheckout;
      // Stripe forgets keys after a day, so the key alone cannot stop a second session.
      stripe.keys.clear();
      expect(yield* startCheckout).toEqual({ ok: true, url: String(stripe.sessions[0]?.url) });
      expect(stripe.sessions).toHaveLength(1);
    }),
  ));

test("paying again after the paid event went missing records the first payment instead", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      yield* startCheckout;
      pay(stripe.sessions[0]);
      stripe.keys.clear();

      expect(yield* startCheckout).toMatchObject({ ok: false, status: 409 });
      expect(yield* readEscrow).toMatchObject({
        escrow_status: "funded_held",
        stripe_payment_intent_id: PAYMENT,
      });
      expect(stripe.sessions).toHaveLength(1);
    }),
  ));

test("a buyer whose session expired without an event gets a new one", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      yield* startCheckout;
      Object.assign(stripe.sessions[0] ?? {}, { status: "expired" });

      expect(yield* startCheckout).toEqual({ ok: true, url: String(stripe.sessions[1]?.url) });
      expect(openSessions()).toHaveLength(1);
    }),
  ));

test("an expired event does not reset a bounty whose payment went through", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      stripe.openSession(BOUNTY).status = "expired";
      pay(stripe.openSession(BOUNTY));

      expect(yield* checkoutExpired).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("funded_held");
      expect(yield* checkoutPaid).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("funded_held");
    }),
  ));

test("an expired event frees the bounty only when no other session is open", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      stripe.openSession(BOUNTY).status = "expired";
      const current = stripe.openSession(BOUNTY);

      expect(yield* checkoutExpired).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("checkout_pending");

      current.status = "expired";
      expect(yield* checkoutExpired).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("unfunded");
    }),
  ));

test("two checkouts started at once give the buyer one payable session", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);

      const replies = yield* Effect.all([startCheckout, startCheckout], {
        concurrency: "unbounded",
      });

      expect(openSessions()).toHaveLength(1);
      const url = String(openSessions()[0]?.url);
      expect(replies).toEqual([
        { ok: true, url },
        { ok: true, url },
      ]);
    }),
  ));

test("cancelling while the checkout is being opened leaves nothing to pay", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "unfunded", null);
      const context = yield* Effect.context<SqlClient.SqlClient>();
      stripe.hooks.set("POST checkout/sessions", () =>
        Effect.runPromiseWith(context)(cancel.pipe(Effect.asVoid)),
      );

      expect(yield* startCheckout).toMatchObject({ ok: false, status: 409 });
      expect(openSessions()).toEqual([]);
    }),
  ));

test("a refunded part cannot be confirmed, so its puller is never marked as owed", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("shipped", "funded_held", PAYMENT);
      stripe.refund(AMOUNT);
      stripe.charge.refunded = AMOUNT;
      expect(yield* chargeRefunded).toBe(200);

      expect(
        yield* executeBountyCommand(BUYER, { action: "confirm_delivery", bountyId: BOUNTY }),
      ).toMatchObject({ ok: false, status: 409 });
      expect(yield* readEscrow).toMatchObject({ status: "shipped", escrow_status: "refunded" });
      expect(stripe.transfers).toEqual([]);
    }),
  ));

test("the hourly check moves an old pending checkout on only as far as Stripe confirms", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      const none = { stale: 0, paid: 0, abandoned: 0, waiting: 0, failed: 0 };

      // Too recent: a buyer may be opening it right now.
      expect(yield* settleStaleCheckouts).toEqual(none);

      yield* ageClaim;
      const session = stripe.openSession(BOUNTY);
      expect(yield* settleStaleCheckouts).toEqual({ ...none, stale: 1, waiting: 1 });

      stripe.failNext("GET checkout/sessions", "server_error", 3);
      expect(yield* settleStaleCheckouts).toEqual({ ...none, stale: 1, failed: 1 });
      expect((yield* readEscrow).escrow_status).toBe("checkout_pending");

      pay(session);
      expect(yield* settleStaleCheckouts).toEqual({ ...none, stale: 1, paid: 1 });
      expect(yield* readEscrow).toMatchObject({
        escrow_status: "funded_held",
        stripe_payment_intent_id: PAYMENT,
      });
      expect(yield* settleStaleCheckouts).toEqual(none);
    }),
  ));

test("the hourly check frees a bounty whose session was never created", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      stripe.openSession("22222222-2222-4222-8222-222222222222");
      yield* ageClaim;

      expect(yield* settleStaleCheckouts).toMatchObject({ stale: 1, abandoned: 1 });
      expect((yield* readEscrow).escrow_status).toBe("unfunded");
    }),
  ));

test("the hourly check refunds a payment made on a cancelled bounty", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("cancelled", "checkout_pending", null);
      pay(stripe.openSession(BOUNTY));
      yield* ageClaim;

      expect(yield* settleStaleCheckouts).toMatchObject({ stale: 1, paid: 1 });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.refunds).toHaveLength(1);
    }),
  ));

test("a paid session is found behind a full page of newer ones", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      pay(stripe.openSession(BOUNTY));

      for (let other = 0; other < 100; other += 1) stripe.openSession(null);
      yield* ageClaim;

      expect(yield* settleStaleCheckouts).toMatchObject({ stale: 1, paid: 1 });
      expect((yield* readEscrow).escrow_status).toBe("funded_held");
    }),
  ));

test("a checkout check that stalls cannot undo a newer attempt", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "checkout_pending", null);
      yield* ageClaim;
      const context = yield* Effect.context<SqlClient.SqlClient>();
      stripe.afterHooks.set("GET checkout/sessions", () =>
        Effect.runPromiseWith(context)(startCheckout.pipe(Effect.asVoid)),
      );

      expect(yield* settleStaleCheckouts).toMatchObject({ stale: 1 });
      expect((yield* readEscrow).escrow_status).toBe("checkout_pending");
      expect(openSessions()).toHaveLength(1);
    }),
  ));

for (const [type, status, chargeStillRefunded] of [
  ["refund.failed", "failed", true],
  ["refund.failed", "failed", false],
  ["refund.updated", "failed", false],
  ["refund.updated", "canceled", false],
] as const) {
  const flag = chargeStillRefunded ? "still marked" : "no longer marked";

  test(`${type} with status ${status} (charge ${flag} refunded) is owed again and never resent`, () =>
    run((clock) =>
      Effect.gen(function* () {
        yield* seedBounty("claimed", "funded_held", PAYMENT);
        expect(yield* cancel).toMatchObject({ ok: true, refund: "refunded" });

        expect(yield* returnRefund(type, status, chargeStillRefunded)).toBe(200);
        expect(yield* readEscrow).toMatchObject({
          status: "cancelled",
          escrow_status: "funded_held",
        });
        expect(stripe.alerts).toContainEqual(
          expect.objectContaining({
            data: { action: "refund_returned", bountyId: BOUNTY, status: "cancelled" },
          }),
        );

        yield* clock.setTime(START + HOUR);
        expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 0 });
        yield* clock.setTime(START + 2 * HOUR);
        expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 0 });
        expect(stripe.posts).toEqual(["refunds"]);
        expect((yield* readEscrow).escrow_status).toBe("funded_held");
      }),
    ));
}

test("a new refund made by a person after one came back settles the bounty", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      yield* cancel;
      yield* returnRefund("refund.failed", "failed", false);
      stripe.refund(AMOUNT);

      expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 1 });
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(stripe.posts).toEqual(["refunds"]);
    }),
  ));

test("a failed refund event repeated after the buyer got the money changes nothing", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("cancelled", "funded_held", PAYMENT);
      stripe.refund(AMOUNT);
      yield* returnRefund("refund.failed", "failed", false);
      stripe.refund(AMOUNT);
      expect(yield* chargeRefunded).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");

      const old = stripe.refunds[0];
      expect(
        yield* webhook("refund.failed", {
          id: String(old?.id),
          payment_intent: PAYMENT,
          status: "failed",
        }),
      ).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("a refunded event delivered after the refund came back does not hide that it is owed", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      yield* cancel;
      yield* returnRefund("refund.failed", "failed", true);

      expect(yield* chargeRefunded).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("funded_held");
    }),
  ));

test("a refund that comes back on a bounty nobody cancelled is left for a person", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.refund(AMOUNT);
      stripe.charge.refunded = AMOUNT;
      expect(yield* chargeRefunded).toBe(200);

      expect(yield* returnRefund("refund.failed", "failed", false)).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.transfers).toEqual([]);
    }),
  ));

for (const [status, refundedAgain, left] of [
  ["failed", false, AMOUNT],
  ["canceled", false, AMOUNT],
  ["failed", true, AMOUNT - 3000],
] as const) {
  test(`a ${status} refund made by hand (made again: ${refundedAgain}) does not hold back the cancellation refund`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("claimed", "funded_held", PAYMENT);
        stripe.refund(3000);
        yield* returnRefund("refund.updated", status, false);
        expect((yield* readEscrow).escrow_status).toBe("funded_held");

        if (refundedAgain) {
          stripe.refund(3000);
          stripe.charge.refunded = 3000;
        }

        expect(yield* cancel).toMatchObject({ ok: true, refund: "refunded" });
        expect(stripe.posts).toEqual(["refunds"]);
        expect(stripe.refunds.at(-1)).toMatchObject({ amount: left, status: "succeeded" });
        expect((yield* readEscrow).escrow_status).toBe("refunded");
      }),
    ));
}

test("a manual refund that failed but still counts at Stripe leaves the buyer owed", () =>
  run((clock) =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      stripe.failNext("POST refunds", "refused");
      expect(yield* cancel).toMatchObject({ ok: true, refund: "pending" });
      stripe.refund(AMOUNT);
      stripe.charge.refunded = AMOUNT;
      expect(yield* chargeRefunded).toBe(200);
      yield* returnRefund("refund.failed", "failed", true);
      expect((yield* readEscrow).escrow_status).toBe("funded_held");

      for (const hours of [1, 2]) {
        yield* clock.setTime(START + hours * HOUR);
        expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 0 });
      }

      expect((yield* readEscrow).escrow_status).toBe("funded_held");
    }),
  ));

for (const amount of [AMOUNT, 3000]) {
  test(`cancelling does not claim a refund while a failed manual one of ${amount} still counts at Stripe`, () =>
    run((clock) =>
      Effect.gen(function* () {
        yield* seedBounty("claimed", "funded_held", PAYMENT);
        stripe.refund(amount);
        stripe.charge.refunded = amount;
        yield* returnRefund("refund.failed", "failed", true);

        expect(yield* cancel).toMatchObject({ ok: true, refund: "pending" });
        yield* clock.setTime(START + HOUR);
        expect(yield* retryOwedBountyRefunds).toEqual({ owed: 1, refunded: 0 });
        expect((yield* readEscrow).escrow_status).toBe("funded_held");
      }),
    ));
}

for (const failedFirst of [true, false]) {
  test(`cancelling refunds the buyer after a manual full refund failed (failure event first: ${failedFirst})`, () =>
    run(() =>
      Effect.gen(function* () {
        yield* seedBounty("claimed", "funded_held", PAYMENT);
        stripe.refund(AMOUNT);
        stripe.charge.refunded = AMOUNT;

        if (!failedFirst) expect(yield* chargeRefunded).toBe(200);

        yield* returnRefund("refund.failed", "failed", false);

        if (failedFirst) expect(yield* chargeRefunded).toBe(200);

        expect(yield* cancel).toMatchObject({ ok: true, refund: "refunded" });
        expect(stripe.posts).toEqual(["refunds"]);
        expect((yield* readEscrow).escrow_status).toBe("refunded");
      }),
    ));
}

test("a refund a person made that failed before its refunded event still stops the payout", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("completed", "ready_for_payout", PAYMENT);
      stripe.refund(AMOUNT);
      expect(yield* returnRefund("refund.failed", "failed", false)).toBe(200);

      expect(yield* chargeRefunded).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
      expect(yield* release).toMatchObject({ ok: false });
      expect(stripe.transfers).toEqual([]);
    }),
  ));

test("a refund update that is not a failure changes nothing", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      yield* cancel;

      expect(
        yield* webhook("refund.updated", {
          id: "re_money_1",
          payment_intent: PAYMENT,
          status: "succeeded",
        }),
      ).toBe(200);
      expect((yield* readEscrow).escrow_status).toBe("refunded");
    }),
  ));

test("a returned refund is still handled after the buyer's account is gone, and others are ignored", () =>
  run(() =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      yield* cancel;
      yield* sql`DELETE FROM bounties.bounty`;
      expect(yield* returnRefund("refund.failed", "failed", false)).toBe(200);

      expect(stripe.alerts).toContainEqual(
        expect.objectContaining({
          data: { action: "refund_returned", bountyId: BOUNTY, status: "deleted" },
        }),
      );

      // Stripe does not know this payment here, so asking about it would fail.
      expect(
        yield* webhook("refund.failed", {
          id: "re_other",
          payment_intent: "pi_other",
          status: "failed",
        }),
      ).toBe(200);
    }),
  ));
