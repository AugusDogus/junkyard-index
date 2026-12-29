import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createHmac } from "node:crypto";
import { Config, ConfigProvider, Effect, Redacted, Schema } from "effect";
import {
  bountyStripeConnectKey,
  checkBountyStripeConnectReadiness,
  createEscrowCheckoutSession,
  createExpressAccount,
  createOnboardingLink,
  fetchExpressAccountStatus,
  findExpressAccountByUserId,
  verifyBountyConnectWebhook,
  type BountyStripeConnect,
} from "../src/bounties/stripe-connect.ts";

const STRIPE_API_VERSION = "2026-11-18.endive";
const CONNECT_WEBHOOK_URL = "https://junkyardindex.com/api/webhooks/stripe-connect";

const CreatedWebhookEndpoint = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^we_[a-zA-Z0-9_]+$/u)),
  secret: Schema.String.check(Schema.isPattern(/^whsec_.+$/u)),
  status: Schema.String,
  application: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled_events: Schema.Array(Schema.String),
});

function signWebhookPayload(payload: string, secret: string, timestampSec: number): string {
  const digest = createHmac("sha256", secret).update(`${timestampSec}.${payload}`).digest("hex");

  return `t=${timestampSec},v1=${digest}`;
}

// End-to-end Stripe Connect Express verification script.
// Strictly refuses live keys so test runs can never create connected accounts in production.
const main = Effect.gen(function* () {
  const key = Redacted.value(yield* Config.Redacted("STRIPE_TEST_SECRET_KEY")).trim();

  if (!/^(?:[sr]k_test|rkcs_test)_/u.test(key)) {
    return yield* Effect.fail(
      new Error("Refusing to run: STRIPE_TEST_SECRET_KEY must be a Stripe test-mode key."),
    );
  }

  const origin = yield* Config.String("BOUNTY_VERIFY_ORIGIN").pipe(
    Config.withDefault("https://junkyardindex.com"),
  );

  const platformWebhookSecret = "whsec_sandbox_platform_verify_secret";

  const connect: BountyStripeConnect = {
    token: Redacted.make(key),
    webhookSecret: Redacted.make(platformWebhookSecret),
    live: false,
    enabled: true,
    onboardingReady: true,
    transport: (url, init) => fetch(url, init),
  };

  // 1. Create a temporary Connect webhook endpoint, verify dual-secret validation, and delete on exit.
  const endpointWire = yield* Effect.tryPromise(async () => {
    const body = new URLSearchParams({
      url: CONNECT_WEBHOOK_URL,
      connect: "true",
      api_version: STRIPE_API_VERSION,
      "enabled_events[0]": "account.updated",
    });

    const response = await fetch("https://api.stripe.com/v1/webhook_endpoints", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "stripe-version": STRIPE_API_VERSION,
      },
      body,
    });

    if (!response.ok) {
      throw new Error(`POST /v1/webhook_endpoints failed with HTTP ${response.status}`);
    }

    return response.json();
  });

  const endpoint = yield* Schema.decodeUnknownEffect(CreatedWebhookEndpoint)(endpointWire);

  yield* Effect.logInfo("Created temporary sandbox Connect webhook endpoint", {
    endpointId: endpoint.id,
    status: endpoint.status,
    hasApplication: Boolean(endpoint.application),
    enabledEvents: endpoint.enabled_events,
  });

  yield* Effect.gen(function* () {
    const userId = "sandbox-verify-" + Date.now();

    const created = yield* createExpressAccount(connect, {
      userId,
      email: "sandbox-puller@junkyardindex.com",
      displayName: "Sandbox Puller",
    });

    yield* Effect.logInfo("Created sandbox Express account", created);

    yield* Effect.gen(function* () {
      const found = yield* findExpressAccountByUserId(connect, userId);

      if (!found || found.accountId !== created.accountId) {
        return yield* Effect.fail(
          new Error(`Expected findExpressAccountByUserId to locate ${created.accountId}`),
        );
      }

      const onboardingUrl = yield* createOnboardingLink(connect, {
        accountId: created.accountId,
        origin,
      });

      const payoutStatus = yield* fetchExpressAccountStatus(connect, created.accountId);
      const bountyId = crypto.randomUUID();

      const checkout = yield* createEscrowCheckoutSession(connect, {
        bountyId,
        attempt: crypto.randomUUID(),
        partName: "Driver Adaptive LED Headlight",
        vehicleLabel: "2018 BMW 330i",
        buyerEmail: "sandbox-buyer@junkyardindex.com",
        bountyCents: 20_000,
        shippingCents: 3500,
        platformFeeCents: 3000,
        pullerPayoutCents: 20_500,
        origin,
      });

      const dualSecretConnect: BountyStripeConnect = {
        ...connect,
        connectWebhookSecret: Redacted.make(endpoint.secret),
      };

      const nowSec = Math.floor(Date.now() / 1000);

      const platformPayload = JSON.stringify({
        type: "checkout.session.completed",
        livemode: false,
        data: {
          object: {
            payment_status: "paid",
            payment_intent: "pi_sandbox_verify_001",
            metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: bountyId },
          },
        },
      });

      const platformEvent = yield* verifyBountyConnectWebhook(
        dualSecretConnect,
        new TextEncoder().encode(platformPayload),
        signWebhookPayload(platformPayload, platformWebhookSecret, nowSec),
      );

      if (platformEvent.kind !== "checkout_funded" || platformEvent.bountyId !== bountyId) {
        return yield* Effect.fail(new Error("Platform webhook dual-secret verification failed"));
      }

      const connectPayload = JSON.stringify({
        type: "account.updated",
        livemode: false,
        account: created.accountId,
        data: {
          object: {
            id: created.accountId,
            details_submitted: true,
            payouts_enabled: true,
            capabilities: { transfers: "active" },
          },
        },
      });

      const connectEvent = yield* verifyBountyConnectWebhook(
        dualSecretConnect,
        new TextEncoder().encode(connectPayload),
        signWebhookPayload(connectPayload, endpoint.secret, nowSec),
      );

      if (
        connectEvent.kind !== "account_updated" ||
        connectEvent.accountId !== created.accountId ||
        connectEvent.payoutStatus !== "enabled"
      ) {
        return yield* Effect.fail(new Error("Connect webhook dual-secret verification failed"));
      }

      const readiness = yield* checkBountyStripeConnectReadiness.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              [bountyStripeConnectKey]: JSON.stringify({
                secretKey: key,
                webhookSecret: platformWebhookSecret,
                connectWebhookSecret: endpoint.secret,
                enabled: true,
                onboardingReady: true,
              }),
              JUNKYARD_PRODUCTION_WRITES: "false",
            }),
          ),
        ),
      );

      yield* Effect.logInfo("Verified Stripe Connect Express sandbox flow", {
        accountId: created.accountId,
        foundAccountId: found.accountId,
        payoutStatus,
        onboardingHost: new URL(onboardingUrl).host,
        checkoutSessionId: checkout.sessionId,
        checkoutHost: new URL(checkout.url).host,
        dualSecretPlatformEvent: platformEvent.kind,
        dualSecretConnectEvent: connectEvent.kind,
        readiness,
      });
    }).pipe(
      Effect.ensuring(
        Effect.tryPromise(() =>
          fetch("https://api.stripe.com/v1/accounts/" + encodeURIComponent(created.accountId), {
            method: "DELETE",
            headers: {
              authorization: "Bearer " + key,
              "stripe-version": STRIPE_API_VERSION,
            },
          }),
        ).pipe(Effect.ignore),
      ),
    );
  }).pipe(
    Effect.ensuring(
      Effect.tryPromise(() =>
        fetch("https://api.stripe.com/v1/webhook_endpoints/" + encodeURIComponent(endpoint.id), {
          method: "DELETE",
          headers: {
            authorization: "Bearer " + key,
            "stripe-version": STRIPE_API_VERSION,
          },
        }),
      ).pipe(Effect.ignore),
    ),
  );
});

NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)));
