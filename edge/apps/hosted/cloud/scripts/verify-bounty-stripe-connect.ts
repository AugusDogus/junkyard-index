import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Config, Effect, Redacted } from "effect";
import {
  createEscrowCheckoutSession,
  createExpressAccount,
  createOnboardingLink,
  fetchExpressAccountStatus,
  type BountyStripeConnect,
} from "../src/bounties/stripe-connect.ts";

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

  const connect: BountyStripeConnect = {
    token: Redacted.make(key),
    webhookSecret: Redacted.make("whsec_local_sandbox_verify"),
    live: false,
    enabled: true,
    transport: (url, init) => fetch(url, init),
  };

  const userId = "sandbox-verify-" + Date.now();

  const created = yield* createExpressAccount(connect, {
    userId,
    email: "sandbox-puller@junkyardindex.com",
    displayName: "Sandbox Puller",
  });

  yield* Effect.logInfo("Created sandbox Express account", created);

  yield* Effect.gen(function* () {
    const onboardingUrl = yield* createOnboardingLink(connect, {
      accountId: created.accountId,
      origin,
    });

    const payoutStatus = yield* fetchExpressAccountStatus(connect, created.accountId);

    const checkout = yield* createEscrowCheckoutSession(connect, {
      bountyId: crypto.randomUUID(),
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

    yield* Effect.logInfo("Verified Stripe Connect Express sandbox flow", {
      accountId: created.accountId,
      payoutStatus,
      onboardingHost: new URL(onboardingUrl).host,
      checkoutSessionId: checkout.sessionId,
      checkoutHost: new URL(checkout.url).host,
    });
  }).pipe(
    Effect.ensuring(
      Effect.tryPromise(() =>
        fetch("https://api.stripe.com/v1/accounts/" + encodeURIComponent(created.accountId), {
          method: "DELETE",
          headers: {
            authorization: "Bearer " + key,
            "stripe-version": "2026-11-18.endive",
          },
        }),
      ).pipe(Effect.ignore),
    ),
  );
});

NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)));
