import { createHmac } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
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
  created: 1790000000,
  metadata: {},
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

test("webhooks authenticate raw bytes, timestamp, mode, and platform account", async () => {
  const settings = billing(async () => Response.error());

  const payload = (live: boolean, account?: string) =>
    JSON.stringify({
      livemode: live,
      type: "customer.subscription.updated",
      ...(account ? { account } : undefined),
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

  expect(await verify(payload(true), now)).toEqual({
    syncCustomerId: "cus_1",
    alert: null,
  });
  await expect(verify(payload(true) + " ", now, payload(true))).rejects.toThrow();
  await expect(verify(payload(false), now)).rejects.toThrow();
  await expect(verify(payload(true, "acct_connected"), now)).rejects.toThrow();
  await expect(verify(payload(true), now - 301)).rejects.toThrow();
});

test("verifyStripeEvent extracts non-PII billing.stripe_alert payloads and preserves customer sync", async () => {
  const settings = billing(async () => Response.error());
  const now = Math.floor(Date.now() / 1000);

  const verifyObject = (event: {
    readonly id?: string;
    readonly type: string;
    readonly account?: string;
    readonly object: unknown;
  }) => {
    const body = JSON.stringify({
      ...(event.id ? { id: event.id } : undefined),
      livemode: true,
      type: event.type,
      ...(event.account ? { account: event.account } : undefined),
      data: { object: event.object },
    });

    const hash = createHmac("sha256", "whsec_fixture")
      .update(String(now) + "." + body)
      .digest("hex");

    return Effect.runPromise(
      verifyStripeEvent(settings, new TextEncoder().encode(body), "t=" + now + ",v1=" + hash),
    );
  };

  // Connected account alert event must still be rejected.
  await expect(
    verifyObject({
      id: "evt_acct_dispute",
      type: "charge.dispute.created",
      account: "acct_123",
      object: { id: "dp_1", amount: 700, currency: "usd" },
    }),
  ).rejects.toThrow();

  // invoice.payment_failed syncs customer AND builds alert without leaking PII.
  const failedInvoice = await verifyObject({
    id: "evt_inv_fail_1",
    type: "invoice.payment_failed",
    object: {
      id: "in_1",
      customer: "cus_1",
      customer_email: "alice@example.invalid",
      customer_name: "Alice Example",
      customer_phone: "+15550109999",
      customer_address: { line1: "123 Secret St" },
      amount_due: 700,
      currency: "usd",
      status: "open",
      billing_reason: "subscription_cycle",
    },
  });

  expect(failedInvoice).toEqual({
    syncCustomerId: "cus_1",
    alert: {
      event: "billing.stripe_alert",
      key: "evt_inv_fail_1",
      data: {
        summary:
          "Stripe invoice payment failed: $7.00 (in_1, customer cus_1, status open, reason subscription_cycle)",
        eventId: "evt_inv_fail_1",
        eventType: "invoice.payment_failed",
        objectId: "in_1",
        customerId: "cus_1",
        chargeId: null,
        paymentIntentId: null,
        amountCents: 700,
        currency: "usd",
        status: "open",
        reason: "subscription_cycle",
      },
    },
  });

  // Dispute with charge/payment_intent and PII in evidence decodes safely with zero PII.
  const dispute = await verifyObject({
    id: "evt_dp_1",
    type: "charge.dispute.created",
    object: {
      id: "dp_1",
      charge: "ch_dp_1",
      payment_intent: "pi_dp_1",
      amount: 6000,
      currency: "usd",
      status: "needs_response",
      reason: "fraudulent",
      evidence: {
        customer_name: "Alice Example",
        customer_email_address: "alice@example.invalid",
        billing_address: "123 Secret St",
      },
    },
  });

  expect(dispute).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "evt_dp_1",
      data: {
        summary:
          "Stripe dispute created: $60.00 (dp_1, charge ch_dp_1, payment_intent pi_dp_1, status needs_response, reason fraudulent)",
        eventId: "evt_dp_1",
        eventType: "charge.dispute.created",
        objectId: "dp_1",
        customerId: null,
        chargeId: "ch_dp_1",
        paymentIntentId: "pi_dp_1",
        amountCents: 6000,
        currency: "usd",
        status: "needs_response",
        reason: "fraudulent",
      },
    },
  });

  // Dispute updated/funds_withdrawn/closed with missing optional fields never fail decoding.
  const minimalDisputeUpdate = await verifyObject({
    id: "evt_dp_upd",
    type: "charge.dispute.updated",
    object: { id: "dp_1", status: null, reason: null },
  });

  expect(minimalDisputeUpdate).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "evt_dp_upd",
      data: {
        summary: "Stripe dispute updated (dp_1)",
        eventId: "evt_dp_upd",
        eventType: "charge.dispute.updated",
        objectId: "dp_1",
        customerId: null,
        chargeId: null,
        paymentIntentId: null,
        amountCents: null,
        currency: null,
        status: null,
        reason: null,
      },
    },
  });

  // Refund updated includes charge/payment_intent and bounty escrow tagging without "total refunded".
  const bountyRefund = await verifyObject({
    id: "evt_ref_bounty",
    type: "charge.refund.updated",
    object: {
      id: "re_bounty_1",
      charge: "ch_bounty_1",
      payment_intent: "pi_bounty_1",
      amount: 8500,
      currency: "usd",
      status: "failed",
      reason: "requested_by_customer",
      failure_reason: "expired_or_canceled_card",
      metadata: { jyi_bounty_id: "11111111-1111-4111-8111-111111111111" },
    },
  });

  expect(bountyRefund).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "evt_ref_bounty",
      data: {
        summary:
          "Stripe refund updated [bounty]: $85.00 (re_bounty_1, charge ch_bounty_1, payment_intent pi_bounty_1, status failed, reason expired_or_canceled_card)",
        eventId: "evt_ref_bounty",
        eventType: "charge.refund.updated",
        objectId: "re_bounty_1",
        customerId: null,
        chargeId: "ch_bounty_1",
        paymentIntentId: "pi_bounty_1",
        amountCents: 8500,
        currency: "usd",
        status: "failed",
        reason: "expired_or_canceled_card",
      },
    },
  });

  // Partial charge refund labels cumulative total refunded, tags bounty transfer_group, and uses fallback key.
  const partialBountyChargeRefund = await verifyObject({
    type: "charge.refunded",
    object: {
      id: "ch_bounty_1",
      payment_intent: "pi_bounty_2",
      amount: 8500,
      amount_refunded: 2500,
      currency: "usd",
      status: "succeeded",
      refunded: false,
      transfer_group: "bounty_11111111-1111-4111-8111-111111111111",
    },
  });

  expect(partialBountyChargeRefund).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "charge.refunded:ch_bounty_1",
      data: {
        summary:
          "Stripe charge refunded [bounty]: $25.00 total refunded (ch_bounty_1, payment_intent pi_bounty_2, status succeeded, reason partial_refund)",
        eventId: "unknown",
        eventType: "charge.refunded",
        objectId: "ch_bounty_1",
        customerId: null,
        chargeId: null,
        paymentIntentId: "pi_bounty_2",
        amountCents: 2500,
        currency: "usd",
        status: "succeeded",
        reason: "partial_refund",
      },
    },
  });

  // Expanded charge/payment_intent/customer objects extract only validated IDs and drop embedded PII.
  const expandedFraudWarning = await verifyObject({
    id: "evt_efw_exp",
    type: "radar.early_fraud_warning.created",
    object: {
      id: "issfr_exp_1",
      charge: { id: "ch_exp_1", receipt_email: "alice@example.invalid" },
      payment_intent: { id: "pi_exp_1", description: "Alice Example" },
      fraud_type: "made_with_stolen_card",
      actionable: true,
    },
  });

  expect(expandedFraudWarning).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "evt_efw_exp",
      data: {
        summary:
          "Stripe early fraud warning (issfr_exp_1, charge ch_exp_1, payment_intent pi_exp_1, status actionable, reason made_with_stolen_card)",
        eventId: "evt_efw_exp",
        eventType: "radar.early_fraud_warning.created",
        objectId: "issfr_exp_1",
        customerId: null,
        chargeId: "ch_exp_1",
        paymentIntentId: "pi_exp_1",
        amountCents: null,
        currency: null,
        status: "actionable",
        reason: "made_with_stolen_card",
      },
    },
  });

  // charge.failed extracts failure_code as reason and ignores dead jyi_flow metadata without jyi_bounty_id.
  const failedCharge = await verifyObject({
    id: "evt_ch_fail_1",
    type: "charge.failed",
    object: {
      id: "ch_fail_1",
      customer: { id: "cus_exp_1", email: "alice@example.invalid" },
      amount: 700,
      currency: "usd",
      status: "failed",
      failure_code: "card_declined",
      metadata: { jyi_flow: "bounty_escrow" },
    },
  });

  expect(failedCharge).toEqual({
    syncCustomerId: null,
    alert: {
      event: "billing.stripe_alert",
      key: "evt_ch_fail_1",
      data: {
        summary:
          "Stripe charge failed: $7.00 (ch_fail_1, customer cus_exp_1, status failed, reason card_declined)",
        eventId: "evt_ch_fail_1",
        eventType: "charge.failed",
        objectId: "ch_fail_1",
        customerId: "cus_exp_1",
        chargeId: null,
        paymentIntentId: null,
        amountCents: 700,
        currency: "usd",
        status: "failed",
        reason: "card_declined",
      },
    },
  });

  // SafeToken filtering rejects free text and email addresses in failure_code, reason, and status.
  const unsafeDispute = await verifyObject({
    id: "evt_dp_unsafe",
    type: "charge.dispute.created",
    object: {
      id: "dp_unsafe",
      status: "needs response alice@example.invalid",
      reason: "customer wrote alice@example.invalid",
    },
  });

  expect(unsafeDispute.alert?.data.status).toBeNull();
  expect(unsafeDispute.alert?.data.reason).toBeNull();
  expect(JSON.stringify(unsafeDispute)).not.toContain("alice@example.invalid");

  const unsafeChargeFail = await verifyObject({
    id: "evt_ch_unsafe",
    type: "charge.failed",
    object: {
      id: "ch_unsafe",
      status: "failed for alice@example.invalid",
      failure_code: "declined alice@example.invalid",
      reason: "card declined by bank",
    },
  });

  expect(unsafeChargeFail.alert?.data.reason).toBeNull();
  expect(unsafeChargeFail.alert?.data.status).toBe("failed");
  expect(JSON.stringify(unsafeChargeFail)).not.toContain("alice@example.invalid");
  expect(JSON.stringify(unsafeChargeFail)).not.toContain("declined");

  // Existing sync-only events do not emit alerts.
  for (const type of [
    "invoice.paid",
    "customer.subscription.updated",
    "checkout.session.completed",
  ]) {
    expect(await verifyObject({ id: "evt_sync", type, object: { customer: "cus_1" } })).toEqual({
      syncCustomerId: "cus_1",
      alert: null,
    });
  }

  // Unknown event returns null sync and null alert.
  expect(
    await verifyObject({
      id: "evt_unknown",
      type: "payment_intent.created",
      object: { id: "pi_1" },
    }),
  ).toEqual({
    syncCustomerId: null,
    alert: null,
  });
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
      yield* addSavedSearchAlertPause;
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

for (const [name, status, expected] of [
  [
    "a failed payment keeps an earlier pause and adds the alerts still on",
    "past_due",
    { email: false, discord: false, emailPaused: true, discordPaused: true },
  ],
  [
    "a sync that never had a plan drops a leftover pause and leaves alerts alone",
    "canceled",
    { email: false, discord: true, emailPaused: false, discordPaused: false },
  ],
] as const)
  test(
    name,
    async () => {
      const settings = billing(async () =>
        Response.json({ data: [subscription(status)], has_more: false }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* createAuth;
          yield* createAlertPreferences;
          yield* addSavedSearchAlertPause;
          yield* sql`CREATE SCHEMA billing`;
          yield* createStripeBilling;
          yield* sql`INSERT INTO auth."user"(id,name,email) VALUES('user','Fixture','fixture@example.invalid')`;
          yield* sql`INSERT INTO billing.stripe_customer(user_id,customer_id,live) VALUES('user','cus_1',true)`;
          yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,discord_alerts_enabled,email_alerts_paused_for_billing)
          VALUES ('a','user','Test','corolla','{}',true,true)`;
          yield* syncStripeCustomer(settings, "cus_1");
          expect(
            yield* sql`SELECT email_alerts_enabled AS email, discord_alerts_enabled AS discord,
            email_alerts_paused_for_billing AS "emailPaused", discord_alerts_paused_for_billing AS "discordPaused"
            FROM alerts.saved_search`,
          ).toEqual([expected]);
        }).pipe(Effect.provide(PgliteClient.layer())),
      );
    },
    15000,
  );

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
      yield* createAlertPreferences;
      yield* addSavedSearchAlertPause;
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
