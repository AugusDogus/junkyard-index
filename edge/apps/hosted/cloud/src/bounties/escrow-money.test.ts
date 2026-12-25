import { afterEach, beforeEach, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createHmac } from "node:crypto";
import { Clock, ConfigProvider, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import {
  executeBountyCommand,
  receiveBountyStripeWebhook,
  retryOwedBountyRefunds,
} from "./service.ts";
import { bountyStripeConnectKey } from "./stripe-connect.ts";

const WEBHOOK_SECRET = "whsec_money_test";
const BUYER = { id: "buyer-1", email: "buyer@example.invalid" } as const;
const BOUNTY = "11111111-1111-4111-8111-111111111111";
const PAYMENT = "pi_money_1";
const AMOUNT = 23_500;
const START = Date.parse("2026-12-01T10:05:00Z");
const HOUR = 3_600_000;

type Fault = "server_error" | "lost_request" | "lost_reply";

interface StoredReply {
  readonly status: number;
  readonly body: unknown;
}

const stripeError = (status: number, code: string, message: string): StoredReply => ({
  status,
  body: { error: { code, message } },
});

// Follows the parts of Stripe the escrow code depends on: a key replays its first answer (failures
// included) and refuses a different body, and a charge can never be refunded past its amount.
class FakeStripe {
  readonly charge = { id: "ch_money_1", amount: AMOUNT, refunded: 0 };
  readonly refunds: string[] = [];
  readonly posts: string[] = [];
  readonly faults: { readonly path: string; readonly fault: Fault }[] = [];
  readonly keys = new Map<string, { readonly body: string; readonly reply: StoredReply }>();

  failNext(path: string, fault: Fault) {
    this.faults.push({ path, fault });
  }

  async handle(url: URL, init?: RequestInit): Promise<Response> {
    await Promise.resolve();
    const path = url.pathname.replace("/v1/", "");
    const at = this.faults.findIndex((entry) => path.startsWith(entry.path));
    const fault = at === -1 ? undefined : this.faults.splice(at, 1)[0]?.fault;

    if (fault === "lost_request") throw new Error("connection reset before Stripe answered");

    const reply = this.keyed(path, init, fault);

    if (fault === "lost_reply") throw new Error("connection reset after Stripe answered");

    return Response.json(reply.body, { status: reply.status });
  }

  private keyed(path: string, init: RequestInit | undefined, fault: Fault | undefined) {
    const body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
    const key = new Headers(init?.headers).get("idempotency-key");
    const known = key === null ? undefined : this.keys.get(key);

    if (known) {
      return known.body === body
        ? known.reply
        : stripeError(400, "idempotency_error", "Keys can only be used with the same parameters");
    }

    if (init?.method === "POST") this.posts.push(path);

    const reply =
      fault === "server_error"
        ? stripeError(500, "api_error", "Stripe had a problem")
        : this.answer(path);

    if (key !== null) this.keys.set(key, { body, reply });

    return reply;
  }

  private answer(path: string): StoredReply {
    if (path === "refunds") {
      if (this.charge.refunded >= this.charge.amount)
        return stripeError(400, "charge_already_refunded", "Charge has already been refunded.");

      this.charge.refunded = this.charge.amount;
      const id = `re_money_${this.refunds.length + 1}`;
      this.refunds.push(id);

      return { status: 200, body: { id, status: "succeeded" } };
    }

    return stripeError(404, "resource_missing", `Unhandled path ${path}`);
  }
}

let stripe = new FakeStripe();
const realFetch = globalThis.fetch;

beforeEach(() => {
  stripe = new FakeStripe();
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      return url.hostname === "api.stripe.com"
        ? stripe.handle(url, init)
        : Promise.reject(new Error(`Unexpected request to ${url.hostname}`));
    },
    { preconnect: realFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const stripeSettings = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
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
  status: "claimed" | "cancelled" | "completed",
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
  readonly payment_intent: string;
  readonly payment_status?: "paid";
  readonly metadata?: { readonly jyi_flow: "bounty_escrow"; readonly jyi_bounty_id: string };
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

const cancel = executeBountyCommand(BUYER, { action: "cancel_bounty", bountyId: BOUNTY });

type Scenario<E> = (clock: TestClock.TestClock) => Effect.Effect<void, E, SqlClient.SqlClient>;

const run = <E>(scenario: Scenario<E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSearch;
      yield* createAuth;
      yield* createBountyBoard;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${BUYER.id}, 'Rob Buyer', ${BUYER.email}, true, now(), now()),
          ('puller-1', 'Sam Puller', 'puller@example.invalid', true, now(), now())`;

      const clock = yield* TestClock.make();
      yield* clock.setTime(START);
      yield* scenario(clock).pipe(Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.scoped, Effect.provide([PgliteClient.layer({}), stripeSettings])),
  );

test("a cancel whose refund fails says so and refunds when repeated", () =>
  run(() =>
    Effect.gen(function* () {
      yield* seedBounty("claimed", "funded_held", PAYMENT);
      stripe.failNext("refunds", "lost_request");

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
      stripe.failNext("refunds", "lost_request");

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
      stripe.failNext("refunds", "server_error");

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
      stripe.failNext("refunds", "lost_reply");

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
