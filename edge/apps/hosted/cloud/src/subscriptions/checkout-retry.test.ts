import { PgliteClient } from "@effect/sql-pglite";
import { plans } from "@junkyard-index/marketing/pricing-plans";
import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { Cookies, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import {
  checkoutReturnTo,
  rememberCheckoutReturn,
  resolveBillingReturnLocation,
} from "./billing-return.ts";
import { startStripeCheckout } from "./stripe-store.ts";
import type { StripeBilling } from "./stripe.ts";

const user = { id: "buyer", email: "buyer@example.invalid" };
const annual = { tier: "full", interval: "annual" } as const;
const monthly = { tier: "full", interval: "monthly" } as const;

// Stripe replays a reused idempotency key only when the parameters match the first request.
function fakeStripe() {
  const requests = new Map<string, { readonly body: string; readonly url: string }>();
  const sessions: Array<{ readonly fields: URLSearchParams; open: boolean }> = [];
  const errors: string[] = [];

  const price = (id: string, cents: number, interval: "month" | "year") =>
    Response.json({
      id,
      active: true,
      livemode: true,
      billing_scheme: "per_unit",
      currency: "usd",
      unit_amount: cents,
      unit_amount_decimal: String(cents),
      transform_quantity: null,
      tax_behavior: "exclusive",
      recurring: { interval, interval_count: 1, usage_type: "licensed" },
    });

  const billing: StripeBilling = {
    token: Redacted.make("fixture"),
    webhookSecret: Redacted.make("whsec_fixture"),
    portalConfiguration: "bpc_1",
    live: true,
    checkout: true,
    prices: {
      liteMonthly: "price_L1",
      liteAnnual: "price_L2",
      fullMonthly: "price_F1",
      fullAnnual: "price_F2",
    },
    transport: async (url, init) => {
      if (url.pathname === "/v1/prices/price_F1")
        return price("price_F1", plans.full.monthly * 100, "month");

      if (url.pathname === "/v1/prices/price_F2")
        return price("price_F2", plans.full.annual * 100, "year");

      if (url.pathname === "/v1/customers") return Response.json({ id: "cus_1", livemode: true });

      if (url.pathname === "/v1/subscriptions") return Response.json({ data: [], has_more: false });

      expect(url.pathname).toBe("/v1/checkout/sessions");
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      expect(key).not.toBe("");
      const body = String(init.body);
      const first = requests.get(key);

      if (first && first.body !== body) {
        errors.push("idempotency_error");

        return Response.json({ error: { type: "idempotency_error" } }, { status: 400 });
      }

      if (first) return Response.json({ url: first.url });

      sessions.push({ fields: new URLSearchParams(body), open: true });
      const session = "https://checkout.stripe.com/c/pay/cs_" + sessions.length;
      requests.set(key, { body, url: session });

      return Response.json({ url: session });
    },
  };

  return {
    billing,
    sessions,
    errors,
    open: () => sessions.filter((session) => session.open).length,
    expire: () => {
      for (const session of sessions) session.open = false;
    },
  };
}

const withBuyer = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createAlertPreferences;
      yield* addSavedSearchAlertPause;
      yield* sql`CREATE SCHEMA billing`;
      yield* createStripeBilling;
      yield* sql`INSERT INTO auth."user"(id,name,email) VALUES(${user.id},'Buyer',${user.email})`;

      return yield* program;
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

// The cookie the browser holds after a checkout response, and where Stripe's success link leads.
const remember = Effect.fnUntraced(function* (url: string | null, returnTo: string | undefined) {
  const response = yield* rememberCheckoutReturn(yield* HttpServerResponse.json({ url }), returnTo);

  return HttpServerResponse.toWeb(response).headers.get("set-cookie") ?? "";
});

const afterPayment = (successUrl: string, setCookie: string) =>
  resolveBillingReturnLocation(
    true,
    checkoutReturnTo(
      new URL(successUrl).searchParams,
      Cookies.parseHeader(setCookie.split(";")[0] ?? ""),
    ),
  );

test("the same plan from another search reopens the first checkout and returns to the newer search", async () => {
  const stripe = fakeStripe();

  await withBuyer(
    Effect.gen(function* () {
      const attempt = Effect.fnUntraced(function* (returnTo: string) {
        const url = yield* startStripeCheckout(stripe.billing, user, annual, undefined, "current");

        return { url, cookie: yield* remember(url, returnTo) };
      });

      const first = yield* attempt("/search?q=Honda+Civic");
      const second = yield* attempt("/search?q=Ford+F-150&radius=50");
      expect(first.url).toBe("https://checkout.stripe.com/c/pay/cs_1");
      expect(second.url).toBe(first.url);

      const success = stripe.sessions[0]?.fields.get("success_url") ?? "";
      expect(afterPayment(success, second.cookie)).toBe(
        "/search?q=Ford+F-150&radius=50&subscription=success",
      );
      expect(stripe.sessions[0]?.fields.get("cancel_url")).toBe(
        "https://junkyardindex.com/subscribe?tier=full&interval=annual",
      );
    }),
  );

  expect(stripe.errors).toEqual([]);
  expect(stripe.open()).toBe(1);
}, 15000);

test("the return cookie is private to billing-return and never carries an off-site path", async () => {
  const success = "https://junkyardindex.com/api/dashboard/billing-return";
  const safe = await Effect.runPromise(remember("https://checkout.stripe.com/x", "/bounties"));

  expect(safe).toStartWith("__Secure-jyi-checkout-return=%2Fbounties;");

  for (const attribute of [
    "Max-Age=7200",
    "Path=/api/dashboard/billing-return",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ])
    expect(safe.split("; ")).toContain(attribute);

  for (const unsafe of [
    undefined,
    "https://evil.example/phish",
    "//evil.example",
    "/auth/sign-in",
  ]) {
    const cleared = await Effect.runPromise(remember("https://checkout.stripe.com/x", unsafe));
    expect(cleared).toStartWith("__Secure-jyi-checkout-return=;");
    expect(cleared.split("; ")).toContain("Max-Age=0");
  }

  for (const forged of ["https://evil.example/phish", "//evil.example", "/\\evil.example"])
    expect(
      afterPayment(success, "__Secure-jyi-checkout-return=" + encodeURIComponent(forged)),
    ).toBe("/settings/searches?checkout=success");

  expect(afterPayment(success + "?returnTo=%2Fsearch%3Fq%3DCivic", safe)).toBe(
    "/search?q=Civic&subscription=success",
  );
});

test("the same plan from the same page reopens the first checkout", async () => {
  const stripe = fakeStripe();

  await withBuyer(
    Effect.gen(function* () {
      const attempt = startStripeCheckout(stripe.billing, user, annual, undefined, "current");
      const first = yield* attempt;
      expect(first).toBe("https://checkout.stripe.com/c/pay/cs_1");
      expect(yield* attempt).toBe(first);
    }),
  );

  expect(stripe.errors).toEqual([]);
  expect(stripe.open()).toBe(1);
}, 15000);

test("another plan cannot open a second checkout until the first has expired", async () => {
  const stripe = fakeStripe();

  await withBuyer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const attempt = (plan: typeof annual | typeof monthly) =>
        startStripeCheckout(stripe.billing, user, plan, undefined, "current");

      const first = yield* attempt(annual);
      expect(yield* attempt(monthly)).toBeNull();
      expect(stripe.open()).toBe(1);
      expect(yield* attempt(annual)).toBe(first);

      yield* sql`UPDATE billing.stripe_customer SET checkout_expires_at=now() - interval '1 second'`;
      stripe.expire();
      expect(yield* attempt(monthly)).toBe("https://checkout.stripe.com/c/pay/cs_2");
      expect(yield* attempt(annual)).toBeNull();
    }),
  );

  expect(stripe.errors).toEqual([]);
  expect(stripe.open()).toBe(1);
}, 15000);
