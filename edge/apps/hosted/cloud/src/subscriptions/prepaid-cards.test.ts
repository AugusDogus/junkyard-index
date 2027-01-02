import { PgliteClient } from "@effect/sql-pglite";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { plans } from "@junkyard-index/marketing/pricing-plans";
import { afterEach, expect, spyOn, test } from "bun:test";
import { ConfigProvider, Effect, Redacted } from "effect";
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
}

function fakeStripe() {
  const requests = new Map<string, { readonly body: string; readonly url: string }>();
  const sessions: URLSearchParams[] = [];
  const subscriptions: Subscription[] = [];
  const writes: string[] = [];
  let cancel: "ok" | "fails" | "response lost" = "ok";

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
          all || row.status !== "canceled" ? [shown(row)] : [],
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
        : Response.json({ card: { funding: payer.funding } });

    const subscription = subscriptions.find(({ id }) => path === "subscriptions/" + id);

    if (!subscription || subscription.status === "canceled")
      return Response.json({ error: { code: "resource_missing" } }, { status: 404 });

    if (init.method === "GET")
      return Response.json({
        ...shown(subscription),
        default_payment_method: "pm_" + subscription.id,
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

    subscription.status = "canceled";

    return cancel === "ok" ? Response.json(shown(subscription)) : Response.error();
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
    setCancel: (next: typeof cancel) => {
      cancel = next;
    },
    subscribe: (funding: string, status = "trialing") => {
      const subscription = {
        id: "sub_" + (subscriptions.length + 1),
        created: Math.floor(Date.now() / 1000) - 30,
        metadata: {},
        status,
        funding,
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

const mockedFetch = spyOn(globalThis, "fetch");

afterEach(() => {
  mockedFetch.mockReset();
});

const withBuyer = (
  program: (
    stripe: ReturnType<typeof fakeStripe>,
  ) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) => {
  const stripe = fakeStripe();

  mockedFetch.mockImplementation(
    Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        stripe.billing.transport(new URL(String(input)), init ?? {}),
      { preconnect: () => {} },
    ),
  );

  return Effect.runPromise(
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
