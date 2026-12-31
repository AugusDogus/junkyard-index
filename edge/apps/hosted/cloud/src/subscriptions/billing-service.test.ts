import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { ConfigProvider, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { createStripeBilling } from "../migrations/stripe.ts";
import {
  billingOverview,
  checkout,
  fullTrialEligible,
  portal,
  receiveStripeWebhook,
} from "./billing-service.ts";
import type { StripeBilling } from "./stripe.ts";

const runInPreviewDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA billing`;
        yield* sql`CREATE TABLE billing.stripe_customer (
          user_id text PRIMARY KEY,
          customer_id text NOT NULL,
          live boolean NOT NULL,
          overview text NOT NULL,
          paid_until timestamptz
        )`;
        yield* sql`CREATE TABLE billing.polar_customer (
          user_id text PRIMARY KEY,
          tier text NOT NULL
        )`;
        yield* sql`INSERT INTO billing.polar_customer (user_id, tier) VALUES ('u-full', 'full'), ('u-lite', 'lite'), ('u-free', 'free')`;
        yield* sql`INSERT INTO billing.stripe_customer (user_id, customer_id, live, overview, paid_until)
          VALUES ('u-stripe', 'cus_123', true, 'active-lite', now() - interval '1 day')`;

        return yield* effect;
      }).pipe(
        Effect.provide(PgliteClient.layer({})),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ JUNKYARD_PREVIEW_WRITES: "true" })),
        ),
      ),
    ),
  );

test("preview billing resolves tiers from the isolated branch DB and disables checkout/portal", async () => {
  const result = await runInPreviewDb(
    Effect.gen(function* () {
      return {
        full: yield* billingOverview("u-full"),
        lite: yield* billingOverview("u-lite"),
        free: yield* billingOverview("u-free"),
        unknown: yield* billingOverview("u-new"),
        stripe: yield* billingOverview("u-stripe"),
        checkoutStripe: yield* checkout({ id: "u-new", email: "new@example.com" }, "stripe", {
          tier: "full",
          interval: "monthly",
        }),
        checkoutPolar: yield* checkout({ id: "u-new", email: "new@example.com" }, "polar", {
          tier: "lite",
          interval: "annual",
        }),
        portalUrl: yield* portal("u-full"),
      };
    }),
  );

  expect(result).toEqual({
    full: "active-full",
    lite: "active-lite",
    free: "checkout-paused",
    unknown: "checkout-paused",
    stripe: "active-lite",
    checkoutStripe: null,
    checkoutPolar: null,
    portalUrl: null,
  });
});

test("fullTrialEligible grants trial to first-time buyers and denies former Polar subscribers", async () => {
  const stripeConfig = JSON.stringify({
    secretKey: "sk_live_fixture",
    webhookSecret: "whsec_fixture",
    portalConfiguration: "bpc_fixture",
    checkout: true,
    prices: {
      liteMonthly: "price_lm",
      liteAnnual: "price_la",
      fullMonthly: "price_fm",
      fullAnnual: "price_fa",
    },
  });

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA billing`;
        yield* sql`CREATE TABLE billing.stripe_customer (
          user_id text PRIMARY KEY,
          customer_id text NOT NULL,
          live boolean NOT NULL,
          overview text NOT NULL,
          paid_until timestamptz
        )`;
        yield* sql`CREATE TABLE billing.polar_subscription (
          user_id text NOT NULL
        )`;
        yield* sql`INSERT INTO billing.polar_subscription (user_id) VALUES ('u-former-polar')`;

        return {
          firstTime: yield* fullTrialEligible("u-first-time"),
          formerPolar: yield* fullTrialEligible("u-former-polar"),
        };
      }).pipe(
        Effect.provide(PgliteClient.layer({})),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_PRODUCTION_WRITES: "true",
              JUNKYARD_STRIPE_BILLING: stripeConfig,
            }),
          ),
        ),
      ),
    ),
  );

  expect(result).toEqual({
    firstTime: true,
    formerPolar: false,
  });
});

const OpsAlertEnvelope = Schema.Struct({
  event: Schema.Literal("billing.stripe_alert"),
  key: Schema.NonEmptyString,
  data: Schema.Struct({
    summary: Schema.NonEmptyString,
    eventId: Schema.NonEmptyString,
    eventType: Schema.NonEmptyString,
    objectId: Schema.NonEmptyString,
    customerId: Schema.NullOr(Schema.String),
    amountCents: Schema.NullOr(Schema.Int),
    currency: Schema.NullOr(Schema.String),
    status: Schema.NullOr(Schema.String),
    reason: Schema.NullOr(Schema.String),
  }),
});

const webhookStripeConfig = JSON.stringify({
  secretKey: "sk_live_fixture",
  webhookSecret: "whsec_fixture",
  portalConfiguration: "bpc_fixture",
  checkout: true,
  prices: {
    liteMonthly: "price_lm",
    liteAnnual: "price_la",
    fullMonthly: "price_fm",
    fullAnnual: "price_fa",
  },
});

const signedStripeRequest = (
  payload: string,
  timestamp = Math.floor(Date.now() / 1000),
  signedBody = payload,
) => {
  const bytes = new TextEncoder().encode(payload);
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

  const hash = createHmac("sha256", "whsec_fixture")
    .update(`${timestamp}.${signedBody}`)
    .digest("hex");

  return { body, signature: `t=${timestamp},v1=${hash}` };
};

test("receiveStripeWebhook preserves sync and rejections while emitting non-PII billing.stripe_alert fail-open", async () => {
  const stripeCalls: string[] = [];
  const rawOpsBodies: string[] = [];
  let subscriptionStatus = "active";
  let failOpsWebhook = false;

  const stripeTransport: StripeBilling["transport"] = async (url) => {
    stripeCalls.push(url.pathname + url.search);

    return Response.json({
      has_more: false,
      data: [
        {
          id: "sub_1",
          customer: "cus_1",
          status: subscriptionStatus,
          cancel_at_period_end: false,
          items: {
            has_more: false,
            data: [{ price: { id: "price_fm" }, current_period_end: 2100000000 }],
          },
        },
      ],
    });
  };

  const opsWebhookTransport: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (failOpsWebhook) throw new Error("ops relay unavailable");

      rawOpsBodies.push(Schema.is(Schema.String)(init?.body) ? init.body : "");

      return new Response("ok", { status: 202 });
    },
    { preconnect: fetch.preconnect },
  );

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createAuth;
        yield* createAlertPreferences;
        yield* sql`CREATE SCHEMA billing`;
        yield* createStripeBilling;
        yield* sql`INSERT INTO auth."user"(id, name, email)
          VALUES ('u-1', 'Fixture User', 'fixture@example.invalid')`;
        yield* sql`INSERT INTO billing.stripe_customer(user_id, customer_id, live)
          VALUES ('u-1', 'cus_1', true)`;

        const deliver = (
          payload: string,
          timestamp = Math.floor(Date.now() / 1000),
          signedBody = payload,
        ) => {
          const { body, signature } = signedStripeRequest(payload, timestamp, signedBody);

          return receiveStripeWebhook(body, signature, { stripeTransport, opsWebhookTransport });
        };

        // Signature, timestamp, livemode, and connected-account rejections are unchanged.
        const badSigPayload = JSON.stringify({
          id: "evt_bad",
          livemode: true,
          type: "charge.dispute.created",
          data: { object: { id: "dp_bad" } },
        });

        expect(
          yield* deliver(badSigPayload + " ", Math.floor(Date.now() / 1000), badSigPayload),
        ).toBe(400);

        expect(yield* deliver(badSigPayload, Math.floor(Date.now() / 1000) - 301)).toBe(400);

        expect(
          yield* deliver(
            JSON.stringify({
              id: "evt_testmode",
              livemode: false,
              type: "charge.dispute.created",
              data: { object: { id: "dp_testmode" } },
            }),
          ),
        ).toBe(400);

        expect(
          yield* deliver(
            JSON.stringify({
              id: "evt_acct",
              livemode: true,
              account: "acct_123",
              type: "charge.dispute.created",
              data: { object: { id: "dp_acct" } },
            }),
          ),
        ).toBe(400);

        expect(stripeCalls).toEqual([]);
        expect(rawOpsBodies).toEqual([]);

        // Existing sync events still sync the customer and do NOT emit billing.stripe_alert.
        for (const eventType of [
          "invoice.paid",
          "customer.subscription.updated",
          "checkout.session.completed",
        ]) {
          const status = yield* deliver(
            JSON.stringify({
              id: `evt_${eventType}`,
              livemode: true,
              type: eventType,
              data: { object: { id: "obj_sync", customer: "cus_1" } },
            }),
          );

          expect(status).toBe(204);
        }

        expect(stripeCalls).toHaveLength(3);
        expect(rawOpsBodies).toEqual([]);

        // Unknown Stripe event returns 204 with no sync and no alert.
        expect(
          yield* deliver(
            JSON.stringify({
              id: "evt_unknown",
              livemode: true,
              type: "payment_intent.created",
              data: { object: { id: "pi_1", customer: "cus_1" } },
            }),
          ),
        ).toBe(204);

        expect(stripeCalls).toHaveLength(3);
        expect(rawOpsBodies).toEqual([]);

        // invoice.payment_failed runs BOTH syncStripeCustomer AND emits billing.stripe_alert.
        subscriptionStatus = "past_due";

        expect(
          yield* deliver(
            JSON.stringify({
              id: "evt_inv_failed",
              livemode: true,
              type: "invoice.payment_failed",
              data: {
                object: {
                  id: "in_fail_1",
                  customer: "cus_1",
                  customer_email: "secret-buyer@example.invalid",
                  customer_name: "Secret Buyer",
                  customer_phone: "+15550199999",
                  customer_address: { line1: "999 Private Ln" },
                  amount_due: 700,
                  currency: "usd",
                  status: "open",
                  billing_reason: "subscription_cycle",
                },
              },
            }),
          ),
        ).toBe(204);

        expect(stripeCalls).toHaveLength(4);
        expect(
          yield* sql<{
            overview: string;
          }>`SELECT overview FROM billing.stripe_customer WHERE customer_id = 'cus_1'`,
        ).toEqual([{ overview: "needs_attention" }]);
        expect(rawOpsBodies).toHaveLength(1);

        // invoice.payment_failed still returns 204 and syncs even if ops webhook transport fails.
        subscriptionStatus = "active";
        failOpsWebhook = true;

        expect(
          yield* deliver(
            JSON.stringify({
              id: "evt_inv_failed_outage",
              livemode: true,
              type: "invoice.payment_failed",
              data: {
                object: {
                  id: "in_fail_2",
                  customer: "cus_1",
                  amount_due: 700,
                  currency: "usd",
                  status: "open",
                  billing_reason: "subscription_cycle",
                },
              },
            }),
          ),
        ).toBe(204);

        expect(stripeCalls).toHaveLength(5);
        expect(
          yield* sql<{
            overview: string;
          }>`SELECT overview FROM billing.stripe_customer WHERE customer_id = 'cus_1'`,
        ).toEqual([{ overview: "active-full" }]);
        failOpsWebhook = false;

        // Alert-only events emit billing.stripe_alert with zero PII and never call syncStripeCustomer.
        const alertOnlyEvents = [
          {
            id: "evt_dp_created",
            type: "charge.dispute.created",
            object: {
              id: "dp_1",
              amount: 700,
              currency: "usd",
              status: "needs_response",
              reason: "fraudulent",
              evidence: {
                customer_email_address: "secret-buyer@example.invalid",
                customer_name: "Secret Buyer",
                billing_address: "999 Private Ln",
              },
            },
          },
          {
            id: "evt_dp_withdrawn",
            type: "charge.dispute.funds_withdrawn",
            object: {
              id: "dp_1",
              amount: 700,
              currency: "usd",
              status: "under_review",
              reason: "fraudulent",
            },
          },
          {
            id: "evt_dp_closed",
            type: "charge.dispute.closed",
            object: {
              id: "dp_1",
              amount: 700,
              currency: "usd",
              status: "won",
              reason: "fraudulent",
            },
          },
          {
            id: "evt_ch_refunded",
            type: "charge.refunded",
            object: {
              id: "ch_ref_1",
              customer: "cus_1",
              amount: 700,
              amount_refunded: 700,
              currency: "usd",
              status: "succeeded",
              refunded: true,
              receipt_email: "secret-buyer@example.invalid",
              billing_details: {
                name: "Secret Buyer",
                email: "secret-buyer@example.invalid",
                phone: "+15550199999",
                address: { line1: "999 Private Ln" },
              },
              payment_method_details: { card: { brand: "visa", last4: "4242" } },
            },
          },
          {
            id: "evt_ref_failed",
            type: "refund.failed",
            object: {
              id: "re_fail_1",
              amount: 700,
              currency: "usd",
              status: "failed",
              reason: "requested_by_customer",
              failure_reason: "expired_or_canceled_card",
            },
          },
          {
            id: "evt_ch_failed",
            type: "charge.failed",
            object: {
              id: "ch_fail_1",
              customer: "cus_1",
              amount: 700,
              currency: "usd",
              status: "failed",
              failure_code: "card_declined",
              failure_message: "Secret card message",
              billing_details: {
                name: "Secret Buyer",
                email: "secret-buyer@example.invalid",
                phone: "+15550199999",
                address: { line1: "999 Private Ln" },
              },
              payment_method_details: { card: { brand: "mastercard", last4: "4242" } },
            },
          },
          {
            id: "evt_radar_efw",
            type: "radar.early_fraud_warning.created",
            object: {
              id: "issfr_1",
              charge: "ch_1",
              fraud_type: "made_with_stolen_card",
              actionable: true,
            },
          },
        ];

        for (const alertEvent of alertOnlyEvents) {
          const status = yield* deliver(
            JSON.stringify({
              id: alertEvent.id,
              livemode: true,
              type: alertEvent.type,
              data: { object: alertEvent.object },
            }),
          );

          expect(status).toBe(204);
        }

        // Still 5 Stripe API calls: alert-only events never triggered syncStripeCustomer.
        expect(stripeCalls).toHaveLength(5);
        expect(rawOpsBodies).toHaveLength(1 + alertOnlyEvents.length);

        const parsedAlerts = rawOpsBodies.map((raw) => {
          for (const forbidden of [
            "secret-buyer@example.invalid",
            "Secret Buyer",
            "+15550199999",
            "999 Private Ln",
            "visa",
            "mastercard",
            "4242",
            "Secret card message",
          ]) {
            expect(raw).not.toContain(forbidden);
          }

          return Schema.decodeUnknownSync(Schema.fromJsonString(OpsAlertEnvelope))(raw);
        });

        expect(parsedAlerts.map((a) => a.data.eventType)).toEqual([
          "invoice.payment_failed",
          "charge.dispute.created",
          "charge.dispute.funds_withdrawn",
          "charge.dispute.closed",
          "charge.refunded",
          "refund.failed",
          "charge.failed",
          "radar.early_fraud_warning.created",
        ]);

        expect(parsedAlerts[1]?.data.customerId).toBeNull();
        expect(parsedAlerts[7]?.data).toMatchObject({
          eventType: "radar.early_fraud_warning.created",
          objectId: "issfr_1",
          customerId: null,
          amountCents: null,
          currency: null,
          status: "actionable",
          reason: "made_with_stolen_card",
        });
      }).pipe(
        Effect.provide(PgliteClient.layer({})),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_PRODUCTION_WRITES: "true",
              JUNKYARD_STRIPE_BILLING: webhookStripeConfig,
              JUNKYARD_OPS_WEBHOOK_URL: "https://relay.t3.codes/webhooks/test-stripe",
              JUNKYARD_OPS_WEBHOOK_SECRET: "test-ops-secret",
            }),
          ),
        ),
      ),
    ),
  );
}, 15000);
