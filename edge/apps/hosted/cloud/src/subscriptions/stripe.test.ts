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
  const load = (secretKey: string, fullAnnual = prices.fullAnnual) =>
    Effect.runPromise(
      stripeSettings.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_PRODUCTION_WRITES: "true",
              [stripeKey]: JSON.stringify({
                secretKey,
                webhookSecret: "whsec_fixture",
                prices: { ...prices, fullAnnual },
                checkout: false,
              }),
            }),
          ),
        ),
      ),
    );

  expect((await load("rk_live_fixture"))?.checkout).toBe(false);
  await expect(load("sk_test_fixture")).rejects.toThrow();
  await expect(load("sk_live_fixture", prices.liteMonthly)).rejects.toThrow();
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
  live: true,
  checkout: true,
  prices,
  transport,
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
      expect(paths).toEqual(["/v1/customers", "/v1/subscriptions", "/v1/checkout/sessions"]);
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
