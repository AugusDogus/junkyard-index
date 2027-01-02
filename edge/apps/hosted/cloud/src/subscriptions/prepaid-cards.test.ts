import { PgliteClient } from "@effect/sql-pglite";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { plans } from "@junkyard-index/marketing/pricing-plans";
import { expect, spyOn, test } from "bun:test";
import { ConfigProvider, Effect, Logger, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import { resolveBillingReturnLocation } from "./billing-return.ts";
import { billingOverview, checkoutReturn, fullTrialEligible } from "./billing-service.ts";
import { startStripeCheckout, syncStripeCustomer } from "./stripe-store.ts";
import { stripeKey, type StripeBilling } from "./stripe.ts";

const user = { id: "buyer", email: "buyer@example.invalid" };
const plan = { tier: "full", interval: "monthly" } as const;
const blocked = "payment_method_options[card][restrictions][funding_types_blocked][0]";

const prices = {
  liteMonthly: "price_L1",
  liteAnnual: "price_L2",
  fullMonthly: "price_F1",
  fullAnnual: "price_F2",
};

interface Subscription {
  readonly id: string;
  readonly created: number;
  readonly metadata: Record<string, string>;
  status: string;
  funding: string;
  defaultOn: "subscription" | "customer" | "nothing";
}

function fakeStripe() {
  const requests = new Map<string, { readonly body: string; readonly url: string }>();
  const sessions: URLSearchParams[] = [];
  const subscriptions: Subscription[] = [];
  const writes: string[] = [];
  const reads: string[] = [];

  const failures: Array<{
    readonly path: string;
    readonly reply: (init: RequestInit) => Response | Promise<Response>;
  }> = [];

  let cancel: "ok" | "fails" | "response lost" | "already canceled" = "ok";
  let listLags = false;

  const shown = (subscription: Subscription) => ({
    id: subscription.id,
    customer: "cus_1",
    status: subscription.status,
    created: subscription.created,
    metadata: subscription.metadata,
    cancel_at_period_end: false,
    items: {
      has_more: false,
      data: [{ price: { id: prices.fullMonthly }, current_period_end: 2100000000 }],
    },
  });

  const transport: StripeBilling["transport"] = async (url, init) => {
    const path = url.pathname.slice("/v1/".length);
    const body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams();

    if (init.method === "GET") reads.push(path + url.search);

    const failure = failures.findIndex((next) => path + url.search === next.path);

    if (failure !== -1) return failures.splice(failure, 1)[0]?.reply(init) ?? Response.error();

    if (path === "prices/price_F1")
      return Response.json({
        id: "price_F1",
        active: true,
        livemode: true,
        billing_scheme: "per_unit",
        currency: "usd",
        unit_amount: plans.full.monthly * 100,
        unit_amount_decimal: String(plans.full.monthly * 100),
        transform_quantity: null,
        tax_behavior: "exclusive",
        recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
      });

    if (path === "customers") return Response.json({ id: "cus_1", livemode: true });

    if (path === "subscriptions") {
      const all = url.searchParams.get("status") === "all";

      return Response.json({
        has_more: false,
        data: subscriptions.flatMap((row) =>
          all || row.status !== "canceled"
            ? [shown(row)]
            : listLags
              ? [{ ...shown(row), status: "trialing" }]
              : [],
        ),
      });
    }

    if (path === "checkout/sessions") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      const first = requests.get(key);

      if (first)
        return first.body === String(body)
          ? Response.json({ url: first.url })
          : Response.json({ error: { type: "idempotency_error" } }, { status: 400 });

      sessions.push(new URLSearchParams(body));
      const session = "https://checkout.stripe.com/c/pay/cs_" + sessions.length;
      requests.set(key, { body: String(body), url: session });

      return Response.json({ url: session });
    }

    const payer = subscriptions.find(({ id }) => path === "payment_methods/pm_" + id);

    if (payer)
      return payer.funding === "unreadable"
        ? Response.json({ error: { type: "invalid_request_error" } }, { status: 403 })
        : Response.json(payer.funding === "none" ? {} : { card: { funding: payer.funding } });

    if (path === "customers/cus_1") {
      const payer = subscriptions.find(({ defaultOn }) => defaultOn === "customer");

      return Response.json({
        invoice_settings: { default_payment_method: payer ? "pm_" + payer.id : null },
      });
    }

    const subscription = subscriptions.find(({ id }) => path === "subscriptions/" + id);

    const missing = () => Response.json({ error: { code: "resource_missing" } }, { status: 404 });

    if (!subscription) return missing();

    if (init.method === "GET")
      return Response.json({
        ...shown(subscription),
        default_payment_method:
          subscription.defaultOn === "subscription" ? "pm_" + subscription.id : null,
      });

    writes.push(init.method + " " + path);

    if (init.method === "POST") {
      for (const [name, value] of body) {
        const key = /^metadata\[(.+)\]$/u.exec(name)?.[1];
        expect(key).toBeDefined();

        if (key) subscription.metadata[key] = value;
      }

      return Response.json(shown(subscription));
    }

    expect(init.method).toBe("DELETE");

    if (cancel === "fails") return Response.json({}, { status: 500 });

    if (subscription.status === "canceled") return missing();

    subscription.status = "canceled";

    if (cancel === "already canceled") return missing();

    if (cancel === "response lost") throw new Error("connection reset");

    return Response.json(shown(subscription));
  };

  const billing: StripeBilling = {
    token: Redacted.make("fixture"),
    webhookSecret: Redacted.make("whsec_fixture"),
    portalConfiguration: "bpc_1",
    live: true,
    checkout: true,
    prices,
    transport,
  };

  return {
    billing,
    requests,
    sessions,
    subscriptions,
    writes,
    reads,
    failOnce: (path: string, reply: (init: RequestInit) => Response | Promise<Response>) => {
      failures.push({ path, reply });
    },
    setListLags: (next: boolean) => {
      listLags = next;
    },
    setCancel: (next: typeof cancel) => {
      cancel = next;
    },
    subscribe: (
      funding: string,
      status = "trialing",
      defaultOn: Subscription["defaultOn"] = "subscription",
    ) => {
      const subscription: Subscription = {
        id: "sub_" + (subscriptions.length + 1),
        created: Math.floor(Date.now() / 1000) - 30 + subscriptions.length,
        metadata: {},
        status,
        funding,
        defaultOn,
      };

      subscriptions.push(subscription);

      return subscription;
    },
  };
}

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    JUNKYARD_PRODUCTION_WRITES: "true",
    [stripeKey]: JSON.stringify({
      secretKey: "rk_live_fixture",
      webhookSecret: "whsec_fixture",
      portalConfiguration: "bpc_1",
      checkout: true,
      prices,
    }),
  }),
);

const withBuyer = async (
  program: (
    stripe: ReturnType<typeof fakeStripe>,
  ) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) => {
  const stripe = fakeStripe();

  const mockedFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        stripe.billing.transport(new URL(String(input)), init ?? {}),
      { preconnect: () => {} },
    ),
  );

  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* addSavedSearchAlertPause;
        yield* sql`CREATE SCHEMA billing`;
        yield* createStripeBilling;
        yield* sql`CREATE TABLE billing.polar_subscription (user_id text NOT NULL)`;
        yield* sql`INSERT INTO auth."user"(id,name,email) VALUES(${user.id},'Buyer',${user.email})`;
        yield* sql`INSERT INTO billing.stripe_customer(user_id,customer_id,live) VALUES(${user.id},'cus_1',true)`;
        yield* program(stripe);
      }).pipe(Effect.provide(PgliteClient.layer()), Effect.provide(config)),
    );
  } finally {
    mockedFetch.mockRestore();
  }
};

const claim = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{ key: string | null; overview: string }>`
    SELECT checkout_key::text AS key, overview FROM billing.stripe_customer`;

  return row;
});

test("a claim opened before this release replays its exact request, and the next one blocks prepaid cards", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const open = startStripeCheckout(stripe.billing, user, plan, "cus_1", "current");
      const expires = Math.floor(Date.now() / 1000) + 1800;
      const key = crypto.randomUUID();
      yield* sql`UPDATE billing.stripe_customer SET checkout_key=${key}, checkout_price='price_F1',
        checkout_expires_at=to_timestamp(${expires})`;

      // The request body the previous release sent, field by field.
      stripe.requests.set(key, {
        url: "https://checkout.stripe.com/c/pay/cs_before",
        body: String(
          new URLSearchParams({
            customer: "cus_1",
            mode: "subscription",
            "line_items[0][price]": "price_F1",
            "line_items[0][quantity]": "1",
            expires_at: String(expires),
            "allowed_payment_method_types[0]": "card",
            allow_promotion_codes: "true",
            "automatic_tax[enabled]": "true",
            "customer_update[address]": "auto",
            "metadata[terms_version]": "current",
            "metadata[terms_accepted_at]": new Date((expires - 3600) * 1000).toISOString(),
            success_url: "https://junkyardindex.com/api/dashboard/billing-return",
            cancel_url: "https://junkyardindex.com/subscribe?tier=full&interval=monthly",
            "subscription_data[trial_period_days]": "7",
          }),
        ),
      });

      expect(yield* open).toBe("https://checkout.stripe.com/c/pay/cs_before");
      expect(stripe.sessions).toEqual([]);

      yield* sql`UPDATE billing.stripe_customer SET checkout_expires_at=now() - interval '1 second'`;
      const next = yield* open;
      expect(next).toBe("https://checkout.stripe.com/c/pay/cs_1");
      expect(yield* open).toBe(next);
      expect(stripe.sessions).toHaveLength(1);
      expect(stripe.sessions[0]?.get(blocked)).toBe("prepaid");
      expect((yield* claim)?.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab]/u);
    }),
  ));

test("a prepaid trial is cancelled, explained, and does not use up the free trial", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const open = startStripeCheckout(stripe.billing, user, plan, "cus_1", "current");
      yield* open;
      const refused = stripe.subscribe("prepaid");

      // The webhook and the returning buyer race; either may come first and both may repeat.
      expect(
        yield* Effect.all([syncStripeCustomer(stripe.billing, "cus_1"), checkoutReturn(user.id)], {
          concurrency: "unbounded",
        }),
      ).toEqual(["none", "prepaid-refused"]);
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
      expect(refused.status).toBe("canceled");
      expect(stripe.writes).toEqual(["POST subscriptions/sub_1", "DELETE subscriptions/sub_1"]);
      expect(yield* claim).toEqual({ key: null, overview: "none" });

      expect(yield* billingOverview(user.id)).toBe("stripe-checkout");
      expect(yield* fullTrialEligible(user.id)).toBe(true);
      expect(yield* open).toBe("https://checkout.stripe.com/c/pay/cs_2");
      expect(stripe.sessions[1]?.get("subscription_data[trial_period_days]")).toBe("7");

      const accepted = stripe.subscribe("debit");
      expect(yield* checkoutReturn(user.id)).toBe(true);
      accepted.status = "canceled";
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
      expect(yield* fullTrialEligible(user.id)).toBe(false);
      expect(stripe.writes).toHaveLength(2);
    }),
  ));

test("an interrupted refusal finishes on the next sync, even if the card changed meanwhile", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const trial = stripe.subscribe("prepaid");
      stripe.setCancel("fails");
      yield* syncStripeCustomer(stripe.billing, "cus_1").pipe(Effect.flip);
      expect(trial.status).toBe("trialing");
      expect((yield* claim)?.overview).toBe("none");

      trial.funding = "debit";
      stripe.setCancel("ok");
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
      expect(trial.status).toBe("canceled");
      expect(yield* fullTrialEligible(user.id)).toBe(true);
    }),
  ));

test("a refusal whose reply was lost still opens a fresh checkout instead of the completed one", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const open = startStripeCheckout(stripe.billing, user, plan, "cus_1", "current");
      const first = yield* open;
      // The buyer opened checkout a minute ago and paid 30 seconds later.
      yield* sql`UPDATE billing.stripe_customer SET checkout_expires_at=checkout_expires_at - interval '1 minute'`;
      stripe.subscribe("prepaid");
      stripe.setCancel("response lost");
      yield* syncStripeCustomer(stripe.billing, "cus_1").pipe(Effect.flip);
      expect((yield* claim)?.key).not.toBeNull();
      expect(yield* checkoutReturn(user.id)).toBe("prepaid-refused");

      const second = yield* open;
      expect(second).not.toBe(first);
      expect(yield* open).toBe(second);
      expect(stripe.sessions[1]?.get("subscription_data[trial_period_days]")).toBe("7");
    }),
  ));

test("only a new trial is ever cancelled over a prepaid card", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const subscription = stripe.subscribe("prepaid", "active");

      // Starting from "none" is the only time a card is checked at all.
      for (const [status, overview] of [
        ["active", "active-full"],
        ["past_due", "needs_attention"],
        ["unpaid", "needs_attention"],
        ["paused", "needs_attention"],
        ["incomplete", "needs_attention"],
      ] as const) {
        subscription.status = status;
        yield* sql`UPDATE billing.stripe_customer SET overview='none', subscription=NULL, paid_until=NULL`;
        expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe(overview);
        expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe(overview);
      }

      subscription.status = "trialing";
      subscription.funding = "credit";
      yield* sql`UPDATE billing.stripe_customer SET overview='none', subscription=NULL, paid_until=NULL`;
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("active-full");

      // A trial that is already running keeps going when its card changes to prepaid.
      subscription.funding = "prepaid";
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("active-full");
      expect(yield* checkoutReturn(user.id)).toBe(true);
      expect(stripe.writes).toEqual([]);
    }),
  ));

test("a trial still starts when Stripe will not show its card", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      stripe.subscribe("unreadable");
      expect(yield* checkoutReturn(user.id)).toBe(true);
      expect(stripe.writes).toEqual([]);
    }),
  ));

test("a card read that fails for a moment is retried within bounds, and a refused read is not", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const card = "payment_methods/pm_sub_1";
      const cardReads = () => stripe.reads.filter((path) => path === card).length;
      const trial = stripe.subscribe("unreadable");

      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("active-full");
      expect(cardReads()).toBe(1);

      yield* sql`UPDATE billing.stripe_customer SET overview='none', subscription=NULL, paid_until=NULL`;
      trial.funding = "credit";
      stripe.failOnce(card, () => Response.json({}, { status: 503 }));
      stripe.failOnce(card, () => Response.json({}, { status: 503 }));
      stripe.failOnce(card, () => Response.json({}, { status: 503 }));
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("active-full");
      expect(cardReads()).toBe(4);

      for (const reply of [
        () => Response.json({}, { status: 503 }),
        () => {
          throw new Error("connection reset");
        },
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"card":'));
                controller.error(new Error("body stream reset"));
              },
            }),
            { status: 200 },
          ),
      ]) {
        yield* sql`UPDATE billing.stripe_customer SET overview='none', subscription=NULL, paid_until=NULL`;
        trial.status = "trialing";
        trial.funding = "prepaid";
        stripe.failOnce(card, reply);
        expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
        expect(trial.status).toBe("canceled");
        delete trial.metadata.prepaid_trial_refused;
      }

      expect(cardReads()).toBe(10);
    }),
  ));

test(
  "a card read that stalls past the 5s attempt timeout is retried and still refuses a prepaid trial",
  () =>
    withBuyer((stripe) =>
      Effect.gen(function* () {
        const card = "payment_methods/pm_sub_1";
        const trial = stripe.subscribe("prepaid");
        let firstAttemptAborted = false;

        stripe.failOnce(card, (init) => {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => {
                firstAttemptAborted = true;
                reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          });
        });

        expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
        expect(firstAttemptAborted).toBe(true);
        expect(trial.status).toBe("canceled");
        expect(stripe.reads.filter((path) => path === card)).toHaveLength(2);
      }),
    ),
  15_000,
);

test("a trial without its own card is checked against the customer's default card", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const trial = stripe.subscribe("prepaid", "trialing", "customer");
      expect(yield* checkoutReturn(user.id)).toBe("prepaid-refused");
      expect(trial.status).toBe("canceled");
    }),
  ));

test("a trial with no card to check starts and leaves a warning", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const messages: unknown[] = [];

      const logger = Logger.layer([
        Logger.make(({ message }) => {
          messages.push(message);
        }),
      ]);

      const trial = stripe.subscribe("prepaid", "trialing", "nothing");
      const sync = syncStripeCustomer(stripe.billing, "cus_1").pipe(Effect.provide(logger));
      expect(yield* sync).toBe("active-full");

      yield* sql`UPDATE billing.stripe_customer SET overview='none', subscription=NULL, paid_until=NULL`;
      trial.defaultOn = "subscription";
      trial.funding = "none";
      expect(yield* sync).toBe("active-full");

      const warning = "A new trial has no card on file, so prepaid was not checked";
      expect(messages.flat()).toEqual([warning, warning]);
      expect(stripe.writes).toEqual([]);
    }),
  ));

test("a refusal succeeds when Stripe says the trial was already cancelled", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      stripe.subscribe("prepaid");
      stripe.setCancel("already canceled");
      expect(yield* checkoutReturn(user.id)).toBe("prepaid-refused");
      expect(yield* claim).toEqual({ key: null, overview: "none" });

      // A lagging list still shows the refused trial, and it stays refused.
      stripe.setListLags(true);
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
      expect(stripe.writes).toHaveLength(2);
    }),
  ));

test("a trial that ended before its first sync is never saved as active", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      stripe.subscribe("credit", "canceled");
      stripe.setListLags(true);
      yield* syncStripeCustomer(stripe.billing, "cus_1").pipe(Effect.flip);
      expect((yield* claim)?.overview).toBe("none");

      stripe.setListLags(false);
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");
      expect(stripe.writes).toEqual([]);
    }),
  ));

test("an old refusal is not repeated after a later subscription ends", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      stripe.subscribe("prepaid");
      expect(yield* checkoutReturn(user.id)).toBe("prepaid-refused");

      const paid = stripe.subscribe("credit", "active");
      expect(yield* checkoutReturn(user.id)).toBe(true);
      paid.status = "canceled";
      expect(yield* checkoutReturn(user.id)).toBe(false);
    }),
  ));

test("the buyer still gets back to the site when the refusal check fails", () =>
  withBuyer((stripe) =>
    Effect.gen(function* () {
      stripe.subscribe("prepaid");
      expect(yield* syncStripeCustomer(stripe.billing, "cus_1")).toBe("none");

      for (let attempt = 0; attempt < 3; attempt += 1) {
        stripe.failOnce("subscriptions?customer=cus_1&status=all&limit=100", () =>
          Response.json({}, { status: 503 }),
        );
      }

      const paid = yield* checkoutReturn(user.id);
      expect(paid).toBe(false);
      expect(resolveBillingReturnLocation(paid, null)).toBe("/settings/searches");
    }),
  ));

test("a refused buyer returns to the subscribe page with their search kept", () => {
  expect(resolveBillingReturnLocation("prepaid-refused", "/search?q=Honda+Civic")).toBe(
    AuthPage.subscribeHref({
      tier: "full",
      interval: "monthly",
      returnTo: "/search?q=Honda+Civic",
    }) + "&declined=prepaid",
  );
  expect(resolveBillingReturnLocation("prepaid-refused", "https://evil.example")).toBe(
    "/subscribe?tier=full&interval=monthly&declined=prepaid",
  );
});
