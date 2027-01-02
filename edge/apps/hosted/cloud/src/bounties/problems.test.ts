import { PgliteClient } from "@effect/sql-pglite";
import type { BountyStatus, EscrowStatus } from "@junkyard-index/hosted-cloud-web/bounties";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ConfigProvider, Effect, Logger, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { createHmac } from "node:crypto";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { readHandoff } from "./handoff.ts";
import { alertStalledDeals, resendProblems } from "./problems.ts";
import { executeBountyCommand, receiveBountyStripeWebhook } from "./service.ts";
import { listBountyBoard } from "./store.ts";
import { bountyStripeConnectKey, type BountyStripeConnect } from "./stripe-connect.ts";

const BUYER = { id: "buyer-1", email: "buyer@example.invalid" } as const;
const PULLER = { id: "puller-1", email: "puller@example.invalid" } as const;
const STRANGER = { id: "someone", email: "someone@example.invalid" } as const;
const BOUNTY = "11111111-1111-4111-8111-111111111111";
const REPORT = "22222222-2222-4222-8222-222222222222";
const PAYMENT = "pi_problem_1";
const WEBHOOK_SECRET = "whsec_problem_test";

const realFetch = globalThis.fetch;
let emails: string[] = [];
let emailKeys: (string | null)[] = [];
let alerts: { readonly key: string; readonly data: Record<string, string> }[] = [];
let mailDown = false;
let alertsDown = false;

beforeEach(() => {
  emails = [];
  emailKeys = [];
  alerts = [];
  mailDown = false;
  alertsDown = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { host } = new URL(input instanceof Request ? input.url : String(input));
      const body = await new Response(init?.body ?? null).text();

      if (host === "mail.example.invalid") {
        if (mailDown) return new Response("down", { status: 503 });
        emails.push(body);
        emailKeys.push(new Headers(init?.headers).get("idempotency-key"));
      } else if (host === "ops.example.invalid") {
        if (alertsDown) return new Response("down", { status: 503 });
        alerts.push(JSON.parse(body));
      } else throw new Error(`Unexpected request to ${host}`);

      return Response.json({});
    },
    { preconnect: realFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const production = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    JUNKYARD_PRODUCTION_WRITES: "true",
    NIGHTMAIL_API_KEY: "nm_test",
    NIGHTMAIL_BASE_URL: "https://mail.example.invalid",
    JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/hook",
    JUNKYARD_OPS_WEBHOOK_SECRET: "ops_problem_test",
    [bountyStripeConnectKey]: JSON.stringify({
      secretKey: "sk_test_problem",
      webhookSecret: WEBHOOK_SECRET,
      enabled: true,
    }),
  }),
);

const stripe: BountyStripeConnect = {
  token: Redacted.make("sk_test_problem"),
  webhookSecret: Redacted.make(WEBHOOK_SECRET),
  live: false,
  enabled: true,
  transport: async () => Response.json({ data: [{ customer_details: { phone: "+15125550134" } }] }),
};

const setDeal = Effect.fnUntraced(function* (
  status: BountyStatus,
  escrow: EscrowStatus = "funded_held",
  daysAgo = 0,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bounties.bounty SET status = ${status}, escrow_status = ${escrow},
    updated_at = now() - make_interval(days => ${daysAgo}),
    pulled_at = now() - make_interval(days => ${daysAgo}),
    shipped_at = now() - make_interval(days => ${daysAgo})`;
});

const report = (
  who: { readonly id: string; readonly email: string },
  requestId = REPORT,
  details?: string,
) =>
  executeBountyCommand(who, {
    action: "report_problem",
    bountyId: BOUNTY,
    requestId,
    reason: "never_arrived",
    details,
  });

const run = <E>(scenario: Effect.Effect<void, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${BUYER.id}, 'Rob Buyer', ${BUYER.email}, true, now(), now()),
          (${PULLER.id}, 'Sam Puller', ${PULLER.email}, true, now(), now())`;

      yield* sql`INSERT INTO bounties.bounty
        (id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
         destination_zip, bounty_cents, shipping_cents, platform_fee_cents, escrow_status,
         stripe_payment_intent_id, claimed_by_user_id, claimed_by_name)
        VALUES (${BOUNTY}::uuid, ${BUYER.id}, 'Rob B.', 'shipped', 'Headlight', 2016, 2018, 'BMW',
          '330i', '78701', 20000, 3500, 3000, 'funded_held', ${PAYMENT}, ${PULLER.id}, 'Sam P.')`;
      yield* scenario;
    }).pipe(Effect.provide([PgliteClient.layer({}), production])),
  );

const reportSeenBy = (id: string) =>
  listBountyBoard({ status: "all" }, { id, displayName: "Test" }).pipe(
    Effect.map(({ bounties }) => bounties[0]?.problemReportedAt ?? null),
  );

test("a report reaches us once, says who to answer, and stays between them and us", () =>
  run(
    Effect.gen(function* () {
      expect(yield* report(BUYER, REPORT, "Tracking says <lost>")).toMatchObject({
        ok: true,
        id: BOUNTY,
        status: "shipped",
      });
      // Sent again because the first answer never arrived.
      expect(yield* report(BUYER, REPORT, "Tracking says <lost>")).toMatchObject({ ok: true });

      expect(emails).toHaveLength(1);
      const email = JSON.parse(emails[0] ?? "");
      expect(email.replyTo).toEqual([BUYER.email]);
      expect(email.subject).toBe("Bounty problem: never arrived (Headlight)");
      expect(email.text).toContain(BOUNTY);
      expect(email.text).toContain("Tracking says <lost>");
      expect(email.html).toContain("&lt;lost&gt;");
      expect(email.html).toContain("https://junkyardindex.com/icon.png");
      expect(email.html).toContain("Open bounty");
      expect(email.html).not.toContain("\u2014");
      expect(Buffer.byteLength(email.html, "utf8")).toBeLessThan(102_400);
      expect(emails[0]).not.toMatch(/78701|5550134|Rob Buyer/u);

      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        key: `problem:${REPORT}`,
        data: { action: "problem_never_arrived", bountyId: BOUNTY, status: "shipped" },
      });
      expect(JSON.stringify(alerts)).not.toContain("lost");

      expect(yield* reportSeenBy(BUYER.id)).not.toBeNull();
      expect(yield* reportSeenBy(PULLER.id)).toBeNull();
      expect(yield* resendProblems).toEqual({ unsent: 0, sent: 0 });
    }),
  ));

test("a report is kept when email is down, and the hourly job sends it", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      mailDown = true;
      expect(yield* report(PULLER)).toMatchObject({ ok: true });
      expect(yield* reportSeenBy(PULLER.id)).not.toBeNull();
      expect(emails).toHaveLength(0);

      yield* sql`UPDATE bounties.problem SET created_at = now() - interval '1 hour'`;
      expect(yield* resendProblems).toEqual({ unsent: 1, sent: 0 });
      expect(yield* resendProblems).toEqual({ unsent: 1, sent: 0 });
      // Back Office heard about it the first time.
      expect(alerts).toHaveLength(1);
      mailDown = false;
      expect(yield* resendProblems).toEqual({ unsent: 1, sent: 1 });
      expect(yield* resendProblems).toEqual({ unsent: 0, sent: 0 });
      expect(emails).toHaveLength(1);
      expect(alerts).toHaveLength(1);
    }),
  ));

test("a report that cannot be saved says so, and logs only what kind of failure it was", async () => {
  const logs: string[] = [];

  const recorded = Logger.layer([
    Logger.make(({ message }) => void logs.push(JSON.stringify(message))),
  ]);

  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE bounties.problem ADD CHECK (reason <> 'never_arrived')`;

      expect(yield* report(BUYER, REPORT, "The box was empty")).toMatchObject({
        ok: false,
        status: 503,
        message: expect.stringContaining("We cannot tell if this was saved"),
      });
    }).pipe(Effect.provide(recorded)),
  );

  const saved = logs.filter((line) => line.includes("Bounty problem report was not saved"));
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatch(/"tag":"SqlError","reason":"[A-Za-z]+"/u);
  expect(logs.join()).not.toContain("The box was empty");
  expect(emails).toHaveLength(0);
});

test("only the two people in a paid deal can report, and not without end", () =>
  run(
    Effect.gen(function* () {
      expect(yield* report(STRANGER)).toMatchObject({ ok: false, status: 404 });

      for (const [status, escrow] of [
        ["claimed", "unfunded"],
        ["shipped", "refunded"],
        ["completed", "payout_released"],
      ] as const) {
        yield* setDeal(status, escrow);
        expect(yield* report(BUYER)).toMatchObject({ ok: false, status: 409 });
      }

      yield* setDeal("shipped");

      for (let i = 0; i < 5; i += 1)
        expect(yield* report(BUYER, crypto.randomUUID())).toMatchObject({ ok: true });

      expect(yield* report(BUYER, crypto.randomUUID())).toMatchObject({ ok: false, status: 409 });
      expect(yield* report(PULLER, crypto.randomUUID())).toMatchObject({ ok: true });
    }),
  ));

test("a report never changes the deal, and the buyer can still confirm", () =>
  run(
    Effect.gen(function* () {
      yield* report(BUYER);
      const sql = yield* SqlClient.SqlClient;

      expect(yield* sql`SELECT status, escrow_status FROM bounties.bounty`).toEqual([
        { status: "shipped", escrow_status: "funded_held" },
      ]);

      const confirmed = yield* sql`SELECT 1`.pipe(
        Effect.andThen(
          executeBountyCommand(BUYER, { action: "confirm_delivery", bountyId: BOUNTY }),
        ),
      );

      expect(confirmed).toMatchObject({ ok: true, status: "completed" });
      expect(emails).toHaveLength(2);
      const deliveryEmail = JSON.parse(emails[1] ?? "");
      expect(deliveryEmail.subject).toBe("Delivery confirmed: Headlight");
      expect(deliveryEmail.html).toContain("https://junkyardindex.com/icon.png");
      expect(deliveryEmail.html).toContain("View bounty");
      expect(deliveryEmail.html).not.toContain("\u2014");
      expect(Buffer.byteLength(deliveryEmail.html, "utf8")).toBeLessThan(102_400);
    }),
  ));

test("only the buyer's report keeps the details open past 30 days, until we settle it", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setDeal("shipped", "funded_held", 31);
      expect(yield* readHandoff(stripe, BUYER.id, BOUNTY)).toMatchObject({ status: 409 });

      // Nobody can keep someone else's address by saying there is a problem.
      yield* report(PULLER);

      for (const { id } of [BUYER, PULLER])
        expect(yield* readHandoff(stripe, id, BOUNTY)).toMatchObject({ status: 409 });

      yield* report(BUYER, crypto.randomUUID());
      expect(yield* readHandoff(stripe, PULLER.id, BOUNTY)).toMatchObject({ ok: true });

      yield* sql`UPDATE bounties.problem SET resolved_at = now()`;
      expect(yield* readHandoff(stripe, BUYER.id, BOUNTY)).toMatchObject({ status: 409 });
    }),
  ));

const dispute = (
  payment: string,
  status = "needs_response",
  event: "created" | "funds_withdrawn" = "created",
  dueBy: number | null = null,
) =>
  Effect.suspend(() => {
    const seconds = Math.floor(Date.now() / 1000);

    const payload = JSON.stringify({
      type: `charge.dispute.${event}`,
      livemode: false,
      data: {
        object: {
          id: "dp_problem_1",
          payment_intent: payment,
          status,
          evidence_details: { due_by: dueBy },
        },
      },
    });

    const digest = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${seconds}.${payload}`)
      .digest("hex");

    return receiveBountyStripeWebhook(
      new TextEncoder().encode(payload).buffer,
      `t=${seconds},v1=${digest}`,
    );
  });

test("a dispute closes the details for both, even with a report open, and alerts us once", () =>
  run(
    Effect.gen(function* () {
      yield* report(BUYER);
      emails = [];
      alerts = [];

      expect(yield* dispute("pi_not_a_bounty")).toBe(200);
      expect(yield* readHandoff(stripe, PULLER.id, BOUNTY)).toMatchObject({ ok: true });
      expect(emails).toHaveLength(0);

      // Stripe sends both events for an ordinary dispute, and may send each again.
      for (const event of ["created", "funds_withdrawn", "funds_withdrawn", "created"] as const)
        expect(yield* dispute(PAYMENT, "needs_response", event)).toBe(200);

      for (const { id } of [BUYER, PULLER])
        expect(yield* readHandoff(stripe, id, BOUNTY)).toMatchObject({ status: 409 });

      expect(emails).toHaveLength(1);
      expect(JSON.parse(emails[0] ?? "").replyTo).toBeUndefined();
      expect(alerts.map(({ data }) => data.action)).toEqual(["problem_payment_disputed"]);
    }),
  ));

test("a bank's question that becomes a dispute is told again, with the deadline", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const question = [PAYMENT, "warning_needs_response", "created", 0] as const;
      const taken = [PAYMENT, "needs_response", "funds_withdrawn", 1_798_761_599] as const;

      expect(yield* dispute(...question)).toBe(200);
      expect(emails[0]).toContain("No money has been taken");
      expect(emails[0]).not.toContain("Stripe takes our answer");

      // Settled too early, and email is down when the dispute comes.
      yield* sql`UPDATE bounties.problem SET resolved_at = now(), created_at = now() - interval '9 days'`;
      mailDown = true;
      expect(yield* dispute(...taken)).toBe(200);
      expect(yield* sql`SELECT 1 FROM bounties.problem WHERE resolved_at IS NULL`).toHaveLength(1);
      mailDown = false;
      expect(yield* resendProblems).toEqual({ unsent: 1, sent: 1 });

      expect(yield* dispute(...taken)).toBe(200);
      expect(yield* dispute(...question)).toBe(200);
      expect(yield* resendProblems).toEqual({ unsent: 0, sent: 0 });

      expect(emails).toHaveLength(2);
      const second = JSON.parse(emails[1] ?? "");
      expect(second.text).toContain("took this payment back");
      expect(second.text).not.toContain("No money has been taken");
      expect(second.text).toContain("Stripe takes our answer until 2026-12-31 23:59 UTC.");
      expect(second.subject).toContain("payment disputed");
      // The mail service drops a second email with the same key.
      expect(new Set(emailKeys).size).toBe(2);

      expect(alerts.map(({ data }) => data.action)).toEqual([
        "problem_payment_inquiry",
        "problem_payment_disputed",
      ]);
      expect(new Set(alerts.map(({ key }) => key)).size).toBe(2);
    }),
  ));

test("a settled dispute stops the note on the page, and the details stay closed", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const noted = (id: string) =>
        listBountyBoard({ status: "all" }, { id, displayName: "Test" }).pipe(
          Effect.map(({ bounties }) => bounties[0]?.paymentDisputed),
        );

      expect(yield* noted(BUYER.id)).toBe(false);
      yield* dispute(PAYMENT);

      for (const { id } of [BUYER, PULLER]) expect(yield* noted(id)).toBe(true);

      expect(yield* noted(STRANGER.id)).toBe(false);
      expect(yield* reportSeenBy(BUYER.id)).toBeNull();

      yield* sql`UPDATE bounties.problem SET resolved_at = now()`;

      for (const { id } of [BUYER, PULLER]) {
        expect(yield* noted(id)).toBe(false);
        expect(yield* readHandoff(stripe, id, BOUNTY)).toMatchObject({ status: 409 });
      }
    }),
  ));

for (const { deal, status, says, never } of [
  {
    deal: ["shipped", "funded_held"],
    status: "needs_response",
    says: ["paid by the buyer, not paid out", "took this payment back", "Nothing is paid out"],
    never: /held|No money has been taken/u,
  },
  {
    deal: ["shipped", "funded_held"],
    status: "warning_needs_response",
    says: ["Reason: payment inquiry", "No money has been taken"],
    never: /held|took|disputed/u,
  },
  {
    deal: ["completed", "payout_released"],
    status: "needs_response",
    says: ["paid out to the puller", "money the bank keeps comes from us"],
    never: /held|blocked|Nothing is paid out/u,
  },
  {
    deal: ["cancelled", "refunded"],
    status: "needs_response",
    says: ["refunded to the buyer", "already refunded, so say that"],
    never: /held|Nothing is paid out/u,
  },
] as const)
  test(`the email about a dispute says where the money really is: ${status}, ${deal[1]}`, async () => {
    emails = [];

    await run(
      Effect.gen(function* () {
        yield* setDeal(deal[0], deal[1]);
        expect(yield* dispute(PAYMENT, status)).toBe(200);
      }),
    );

    const { text } = JSON.parse(emails[0] ?? "{}");

    for (const line of says) expect(text).toContain(line);

    expect(text).not.toMatch(never);
  });

test("each stalled step alerts us once, late enough, and only when it arrived", () =>
  run(
    Effect.gen(function* () {
      for (const [status, early, late] of [
        ["claimed", 6, 8],
        ["pulled", 9, 11],
        ["shipped", 9, 11],
      ] as const) {
        yield* setDeal(status, "funded_held", early);
        expect(yield* alertStalledDeals).toEqual({ stalled: 0, sent: 0 });

        yield* setDeal(status, "funded_held", late);
        alertsDown = true;
        expect(yield* alertStalledDeals).toEqual({ stalled: 1, sent: 0 });
        alertsDown = false;
        expect(yield* alertStalledDeals).toEqual({ stalled: 1, sent: 1 });
        expect(yield* alertStalledDeals).toEqual({ stalled: 0, sent: 0 });
      }

      yield* setDeal("claimed", "unfunded", 90);
      yield* setDeal("completed", "payout_released", 90);
      expect(yield* alertStalledDeals).toEqual({ stalled: 0, sent: 0 });
      expect(alerts.map(({ data }) => data.action)).toEqual([
        "stalled_paid",
        "stalled_pulled",
        "stalled_shipped",
      ]);
      expect(emails).toHaveLength(0);
    }),
  ));
