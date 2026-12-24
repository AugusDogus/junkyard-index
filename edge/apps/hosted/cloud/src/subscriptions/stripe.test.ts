import { createHmac } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import { readInboxEntitlement } from "../alert-inbox/entitlement.ts";
import { startStripeCheckout, stripeCustomer, syncStripeCustomer } from "./stripe-store.ts";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Redacted } from "effect";
import {
  checkoutPrice,
  stripeKey,
  stripeSettings,
  stripeSnapshot,
  verifyStripeEvent,
  type StripeBilling,
} from "./stripe.ts";

const prices = {
  liteMonthly: "price_L1",
  liteAnnual: "price_L2",
  fullMonthly: "price_F1",
  fullAnnual: "price_F2",
};

test("Stripe must match the Worker environment and every price must be distinct", async () => {
  const load = (
    secretKey: string,
    fullAnnual = prices.fullAnnual,
    portalConfiguration = "bpc_1",
    production = true,
  ) =>
    Effect.runPromise(
      stripeSettings.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_PRODUCTION_WRITES: String(production),
              [stripeKey]: JSON.stringify({
                secretKey,
                webhookSecret: "whsec_fixture",
                portalConfiguration,
                prices: { ...prices, fullAnnual },
                checkout: false,
              }),
            }),
          ),
        ),
      ),
    );

  expect((await load("rk_live_fixture"))?.checkout).toBe(false);
  expect((await load("rkcs_test_fixture", prices.fullAnnual, "bpc_1", false))?.live).toBe(false);
  await expect(load("rkcs_test_fixture")).rejects.toThrow();
  await expect(load("rkcs_live_fixture")).rejects.toThrow();
  await expect(load("sk_test_fixture")).rejects.toThrow();
  await expect(load("sk_live_fixture", prices.liteMonthly)).rejects.toThrow();
  await expect(load("rk_live_fixture", prices.fullAnnual, "price_F1")).rejects.toThrow();
});

const subscription = (status: string, price = "price_F1") => ({
  id: "sub_1",
  status,
  customer: "cus_1",
  cancel_at_period_end: true,
  items: { has_more: false, data: [{ price: { id: price }, current_period_end: 2100000000 }] },
});

test("only recognized active or trialing Stripe prices grant access", async () => {
  const resolve = (status: string, price?: string) =>
    Effect.runPromise(stripeSnapshot([subscription(status, price)], "cus_1", prices));

  expect((await resolve("active")).overview).toBe("active-full");
  expect((await resolve("trialing", "price_L2")).overview).toBe("active-lite");

  for (const status of ["incomplete", "unpaid", "past_due", "paused"])
    expect((await resolve(status)).overview).toBe("needs_attention");

  expect((await resolve("canceled")).overview).toBe("none");
  await expect(resolve("active", "price_unknown")).rejects.toThrow();
  await expect(resolve("unexpected")).rejects.toThrow();
  await expect(
    Effect.runPromise(stripeSnapshot([subscription("active")], "cus_other", prices)),
  ).rejects.toThrow();
  await expect(
    Effect.runPromise(
      stripeSnapshot([subscription("active"), subscription("past_due")], "cus_1", prices),
    ),
  ).rejects.toThrow();
});

const billing = (transport: StripeBilling["transport"]): StripeBilling => ({
  token: Redacted.make("fixture"),
  webhookSecret: Redacted.make("whsec_fixture"),
  portalConfiguration: "bpc_1",
  live: true,
  checkout: true,
  prices,
  transport,
});

const stripePrice = (id: string, unitAmount: number, interval: string) => ({
  id,
  active: true,
  livemode: true,
  billing_scheme: "per_unit",
  currency: "usd",
  unit_amount: unitAmount,
  unit_amount_decimal: String(unitAmount),
  transform_quantity: null,
  tax_behavior: "exclusive",
  recurring: { interval, interval_count: 1, usage_type: "licensed" },
});

test("checkout only uses the USD price and billing interval the buyer selected", async () => {
  for (const [tier, interval, id, amount] of [
    ["lite", "monthly", "price_L1", 300],
    ["lite", "annual", "price_L2", 3000],
    ["full", "monthly", "price_F1", 700],
    ["full", "annual", "price_F2", 6000],
  ] as const) {
    const price = stripePrice(id, amount, interval === "monthly" ? "month" : "year");

    const settings = billing(async (url) => {
      expect(url.pathname).toBe("/v1/prices/" + id);

      return Response.json(price);
    });

    expect(await Effect.runPromise(checkoutPrice(settings, { tier, interval }))).toBe(id);
  }

  const monthly = stripePrice("price_L1", 300, "month");

  for (const change of [
    { active: false },
    { livemode: false },
    { id: "price_F2" },
    { currency: "eur" },
    { unit_amount: 700 },
    { unit_amount_decimal: "300.4" },
    { tax_behavior: "inclusive" },
    { recurring: { ...monthly.recurring, interval: "year" } },
    { recurring: { ...monthly.recurring, interval_count: 2 } },
  ]) {
    const settings = billing(async () => Response.json({ ...monthly, ...change }));
    await expect(
      Effect.runPromise(checkoutPrice(settings, { tier: "lite", interval: "monthly" })),
    ).rejects.toThrow();
  }
});

test("webhooks authenticate raw bytes, timestamp and mode, then return only the customer ID", async () => {
  const settings = billing(async () => Response.error());

  const payload = (live: boolean) =>
    JSON.stringify({
      livemode: live,
      type: "customer.subscription.updated",
      data: { object: { customer: "cus_1", status: "active" } },
    });

  const verify = (body: string, timestamp: number, signed = body) => {
    const hash = createHmac("sha256", "whsec_fixture")
      .update(String(timestamp) + "." + signed)
      .digest("hex");

    return Effect.runPromise(
      verifyStripeEvent(
        settings,
        new TextEncoder().encode(body),
        "t=" + timestamp + ",v1=old,v1=" + hash,
      ),
    );
  };

  const now = Math.floor(Date.now() / 1000);

  expect(await verify(payload(true), now)).toBe("cus_1");
  await expect(verify(payload(true) + " ", now, payload(true))).rejects.toThrow();
  await expect(verify(payload(false), now)).rejects.toThrow();
  await expect(verify(payload(true), now - 301)).rejects.toThrow();
});

test("bind before checkout, retry with the same key, reconcile access and stop alerts on downgrade", async () => {
  const user = { id: "user", email: "fixture@example.invalid" };
  const plan = { tier: "lite", interval: "annual" } as const;
  const keys: string[] = [];
  const paths: string[] = [];
  let status = "canceled";

  const settings = billing(async (url, init) => {
    expect(url.origin).toBe("https://api.stripe.com");
    expect(init.redirect).toBe("manual");
    const fields = new URLSearchParams(String(init.body));
    const headers = new Headers(init.headers);
    paths.push(url.pathname);

    if (url.pathname === "/v1/prices/price_L2")
      return Response.json(stripePrice("price_L2", 3000, "year"));

    if (url.pathname === "/v1/prices/price_F2")
      return Response.json(stripePrice("price_F2", 6000, "year"));

    if (url.pathname === "/v1/customers") {
      expect(fields.get("metadata[userId]")).toBe(user.id);
      expect(headers.get("idempotency-key")).toBe("junkyard-customer-user");

      return Response.json({ id: "cus_1", livemode: true });
    }

    if (url.pathname === "/v1/subscriptions") {
      expect(url.searchParams.get("customer")).toBe("cus_1");

      return Response.json({ data: [subscription(status)], has_more: false });
    }

    expect(url.pathname).toBe("/v1/checkout/sessions");
    keys.push(headers.get("idempotency-key") ?? "");
    expect(fields.get("line_items[0][price]")).toBe("price_L2");
    expect(fields.get("line_items[0][quantity]")).toBe("1");
    expect(fields.get("mode")).toBe("subscription");
    expect(fields.get("automatic_tax[enabled]")).toBe("true");
    expect(fields.get("customer_update[address]")).toBe("auto");
    expect(fields.get("allowed_payment_method_types[0]")).toBe("card");
    expect(fields.get("allow_promotion_codes")).toBe("true");
    expect(fields.get("subscription_data[trial_period_days]")).toBeNull();
    expect(fields.get("success_url")).toBe(
      "https://junkyardindex.com/api/dashboard/billing-return",
    );
    expect(fields.get("cancel_url")).toBe(
      "https://junkyardindex.com/subscribe?tier=lite&interval=annual",
    );
    expect(fields.get("customer")).toBe("cus_1");
    expect(fields.get("metadata[terms_version]")).toBe("current");

    return Response.json({ url: "https://checkout.stripe.com/test" });
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* sql`CREATE SCHEMA billing`;
      yield* createStripeBilling;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('user','Fixture','fixture@example.invalid')`;
      yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled)
      VALUES ('a','user','Test','','{}',true)`;

      expect(yield* syncStripeCustomer(settings, "cus_unbound")).toBeNull();
      expect(paths).toEqual([]);
      expect(yield* startStripeCheckout(settings, user, plan, undefined, "current")).toBe(
        "https://checkout.stripe.com/test",
      );
      expect(paths).toEqual([
        "/v1/prices/price_L2",
        "/v1/customers",
        "/v1/subscriptions",
        "/v1/checkout/sessions",
      ]);
      expect((yield* stripeCustomer(user.id))?.customer_id).toBe("cus_1");
      yield* startStripeCheckout(settings, user, plan, "cus_1", "current");
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      expect(
        yield* startStripeCheckout(settings, user, { ...plan, tier: "full" }, "cus_1", "current"),
      ).toBeNull();

      status = "active";
      expect(yield* syncStripeCustomer(settings, "cus_1")).toBe("active-full");
      expect(yield* startStripeCheckout(settings, user, plan, "cus_1", "current")).toBeNull();
      expect(keys.length).toBe(2);
      expect((yield* readInboxEntitlement(user.id, "2030-01-01T00:00:00Z"))?.tier).toBe("full");
      expect(yield* readInboxEntitlement(user.id, "2040-01-01T00:00:00Z")).toBeNull();

      status = "unexpected";
      yield* syncStripeCustomer(settings, "cus_1").pipe(Effect.flip);
      expect((yield* stripeCustomer(user.id))?.overview).toBe("active-full");

      status = "past_due";
      expect(yield* syncStripeCustomer(settings, "cus_1")).toBe("needs_attention");
      yield* syncStripeCustomer(settings, "cus_1");
      expect((yield* readInboxEntitlement(user.id, "2030-01-01T00:00:00Z"))?.tier).toBe("free");
      expect(
        yield* sql`SELECT email_alerts_enabled,email_config_version FROM alerts.saved_search`,
      ).toEqual([{ email_alerts_enabled: false, email_config_version: 2 }]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 15000);

test("Full checkout grants a 7-day free trial only to first-time subscribers", async () => {
  const seenTrialDays: Array<string | null> = [];
  let priorStripeSub = false;

  const settings = billing(async (url, init) => {
    const fields = new URLSearchParams(String(init.body));

    if (url.pathname === "/v1/prices/price_F1")
      return Response.json(stripePrice("price_F1", 700, "month"));

    if (url.pathname === "/v1/prices/price_F2")
      return Response.json(stripePrice("price_F2", 6000, "year"));

    if (url.pathname === "/v1/customers") {
      return Response.json({ id: "cus_" + fields.get("metadata[userId]"), livemode: true });
    }

    if (url.pathname === "/v1/subscriptions") {
      if (url.searchParams.get("status") === "all") {
        return Response.json({
          data: priorStripeSub ? [subscription("canceled")] : [],
          has_more: false,
        });
      }

      return Response.json({ data: [], has_more: false });
    }

    expect(url.pathname).toBe("/v1/checkout/sessions");
    seenTrialDays.push(fields.get("subscription_data[trial_period_days]"));

    return Response.json({ url: "https://checkout.stripe.com/trial-test" });
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* sql`CREATE SCHEMA billing`;
      yield* createStripeBilling;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES
        ('u1','First Monthly','u1@example.invalid'),
        ('u2','First Annual','u2@example.invalid'),
        ('u3','Returning Stripe','u3@example.invalid'),
        ('u4','Former Polar','u4@example.invalid')`;

      priorStripeSub = false;
      expect(
        yield* startStripeCheckout(
          settings,
          { id: "u1", email: "u1@example.invalid" },
          { tier: "full", interval: "monthly" },
          undefined,
          "current",
          { priorSubscription: false },
        ),
      ).toBe("https://checkout.stripe.com/trial-test");

      expect(
        yield* startStripeCheckout(
          settings,
          { id: "u2", email: "u2@example.invalid" },
          { tier: "full", interval: "annual" },
          undefined,
          "current",
          { priorSubscription: false },
        ),
      ).toBe("https://checkout.stripe.com/trial-test");

      priorStripeSub = true;
      expect(
        yield* startStripeCheckout(
          settings,
          { id: "u3", email: "u3@example.invalid" },
          { tier: "full", interval: "monthly" },
          undefined,
          "current",
          { priorSubscription: false },
        ),
      ).toBe("https://checkout.stripe.com/trial-test");

      priorStripeSub = false;
      expect(
        yield* startStripeCheckout(
          settings,
          { id: "u4", email: "u4@example.invalid" },
          { tier: "full", interval: "monthly" },
          undefined,
          "current",
          { priorSubscription: true },
        ),
      ).toBe("https://checkout.stripe.com/trial-test");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(seenTrialDays).toEqual(["7", "7", null, null]);
}, 15000);

test("startStripeCheckout carries validated same-site returnTo in success_url and cancel_url and drops off-site values", async () => {
  const seenUrls: Array<{ readonly success: string | null; readonly cancel: string | null }> = [];

  const settings = billing(async (url, init) => {
    const fields = new URLSearchParams(String(init.body));

    if (url.pathname === "/v1/prices/price_F2")
      return Response.json(stripePrice("price_F2", 6000, "year"));

    if (url.pathname === "/v1/customers")
      return Response.json({ id: "cus_" + fields.get("metadata[userId]"), livemode: true });

    if (url.pathname === "/v1/subscriptions") return Response.json({ data: [], has_more: false });

    expect(url.pathname).toBe("/v1/checkout/sessions");
    seenUrls.push({
      success: fields.get("success_url"),
      cancel: fields.get("cancel_url"),
    });

    return Response.json({ url: "https://checkout.stripe.com/return-test" });
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* sql`CREATE SCHEMA billing`;
      yield* createStripeBilling;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES
        ('r1','Valid Return','r1@example.invalid'),
        ('r2','Evil Return','r2@example.invalid')`;

      yield* startStripeCheckout(
        settings,
        { id: "r1", email: "r1@example.invalid" },
        { tier: "full", interval: "annual" },
        undefined,
        "current",
        { priorSubscription: false, returnTo: "/search?q=2006+Toyota+Tundra&radius=50" },
      );

      yield* startStripeCheckout(
        settings,
        { id: "r2", email: "r2@example.invalid" },
        { tier: "full", interval: "annual" },
        undefined,
        "current",
        { priorSubscription: false, returnTo: "https://evil.example/phish" },
      );
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(seenUrls).toEqual([
    {
      success:
        "https://junkyardindex.com/api/dashboard/billing-return?returnTo=%2Fsearch%3Fq%3D2006%2BToyota%2BTundra%26radius%3D50",
      cancel:
        "https://junkyardindex.com/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3D2006%2BToyota%2BTundra%26radius%3D50",
    },
    {
      success: "https://junkyardindex.com/api/dashboard/billing-return",
      cancel: "https://junkyardindex.com/subscribe?tier=full&interval=annual",
    },
  ]);
}, 15000);
