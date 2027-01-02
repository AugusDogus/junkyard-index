import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createHmac } from "node:crypto";
import { ConfigProvider, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import {
  abandonCheckout,
  markEscrowFunded,
  markEscrowRefundedByBounty,
  prepareEscrowCheckout,
  readPayoutReleaseCandidate,
  readPullerStripeAccount,
  readRefundCandidate,
  recordPayoutReleased,
  savePullerStripeAccount,
  updatePullerPayoutStatusByAccount,
} from "./escrow-store.ts";
import { mutateBounty } from "./store.ts";
import {
  BountyStripeError,
  bountyConnectWebhookSecretKey,
  bountyStripeConnectKey,
  bountyStripeConnectSettings,
  createEscrowCheckoutSession,
  createExpressAccount,
  createOnboardingLink,
  derivePayoutStatus,
  isConnectPlatformNotReadyError,
  refundEscrowPayment,
  releasePullerTransfer,
  verifyBountyConnectWebhook,
  type BountyStripeConnect,
} from "./stripe-connect.ts";

function signStripeWebhook(payload: string, secret: string, timestampSec: number): string {
  const digest = createHmac("sha256", secret).update(`${timestampSec}.${payload}`).digest("hex");

  return `t=${timestampSec},v1=${digest}`;
}

test("stripe Connect config blocks live keys outside production and accepts test keys in preview", async () => {
  const testSecret = JSON.stringify({
    secretKey: "sk_test_1234567890abcdef",
    webhookSecret: "whsec_test_1234567890",
    enabled: true,
  });

  const liveSecret = JSON.stringify({
    secretKey: "sk_live_1234567890abcdef",
    webhookSecret: "whsec_live_1234567890",
    enabled: true,
  });

  const previewTest = await Effect.runPromise(
    bountyStripeConnectSettings.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [bountyStripeConnectKey]: testSecret,
            JUNKYARD_PRODUCTION_WRITES: "false",
          }),
        ),
      ),
    ),
  );

  expect(previewTest).not.toBeNull();
  expect(previewTest?.live).toBe(false);

  const previewLiveBlocked = await Effect.runPromise(
    bountyStripeConnectSettings.pipe(
      Effect.result,
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [bountyStripeConnectKey]: liveSecret,
            JUNKYARD_PRODUCTION_WRITES: "false",
          }),
        ),
      ),
    ),
  );

  expect(Result.isFailure(previewLiveBlocked)).toBe(true);

  const prodLive = await Effect.runPromise(
    bountyStripeConnectSettings.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [bountyStripeConnectKey]: liveSecret,
            JUNKYARD_PRODUCTION_WRITES: "true",
          }),
        ),
      ),
    ),
  );

  expect(prodLive?.live).toBe(true);

  // Empty or invalid JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET omits connectWebhookSecret without breaking core config.
  const tolerant = await Effect.runPromise(
    bountyStripeConnectSettings.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [bountyStripeConnectKey]: testSecret,
            [bountyConnectWebhookSecretKey]: "not-a-whsec",
            JUNKYARD_PRODUCTION_WRITES: "false",
          }),
        ),
      ),
    ),
  );

  expect(tolerant).not.toBeNull();
  expect(tolerant?.connectWebhookSecret).toBeUndefined();

  // Valid JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET binds connectWebhookSecret independently of JUNKYARD_BOUNTY_STRIPE_CONNECT.
  const withConnectSecret = await Effect.runPromise(
    bountyStripeConnectSettings.pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [bountyStripeConnectKey]: testSecret,
            [bountyConnectWebhookSecretKey]: "whsec_connect_separate_secret",
            JUNKYARD_PRODUCTION_WRITES: "false",
          }),
        ),
      ),
    ),
  );

  expect(withConnectSecret).not.toBeNull();
  expect(withConnectSecret?.connectWebhookSecret).toBeDefined();

  expect(
    isConnectPlatformNotReadyError(
      new BountyStripeError({
        operation: "accounts",
        status: 400,
        detail: "HTTP 400: You must acknowledge the responsibilities of managing losses first.",
      }),
    ),
  ).toBe(true);
});

test("stripe Connect API helpers construct valid Express, Checkout, Transfer, Refund, and Webhook requests", async () => {
  const calls: Array<{ readonly path: string; readonly method: string; readonly body: string }> =
    [];

  const connect: BountyStripeConnect = {
    token: Redacted.make("sk_test_mock_key"),
    webhookSecret: Redacted.make("whsec_mock_secret"),
    live: false,
    enabled: true,
    transport: async (url, init) => {
      const path = url.pathname.replace(/^\/v1\//u, "");
      const body = init.body instanceof URLSearchParams ? init.body.toString() : "";
      calls.push({ path, method: init.method ?? "GET", body });

      if (path === "accounts") {
        return Response.json({
          id: "acct_1TestPuller001",
          details_submitted: false,
          payouts_enabled: false,
          capabilities: { transfers: "inactive" },
        });
      }

      if (path === "account_links") {
        return Response.json({ url: "https://connect.stripe.com/express/onboarding/test" });
      }

      if (path === "checkout/sessions") {
        return Response.json({
          id: "cs_test_bounty_001",
          url: "https://checkout.stripe.com/c/pay/cs_test_bounty_001",
        });
      }

      if (path === "payment_intents/pi_test_001") {
        return Response.json({
          id: "pi_test_001",
          latest_charge: {
            id: "ch_test_001",
            amount: 23_500,
            amount_refunded: 0,
            disputed: false,
            refunds: { data: [] },
          },
        });
      }

      if (path === "transfers") {
        return Response.json({ id: "tr_test_001" });
      }

      if (path === "refunds") {
        return Response.json({ id: "re_test_001" });
      }

      return new Response("not found", { status: 404 });
    },
  };

  expect(
    derivePayoutStatus({
      id: "acct_1A",
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
    }),
  ).toBe("enabled");

  expect(
    derivePayoutStatus({
      id: "acct_1B",
      details_submitted: true,
      requirements: { disabled_reason: "requirements.past_due" },
    }),
  ).toBe("restricted");

  // Stripe also gives a reason before the puller has finished its form.
  expect(
    derivePayoutStatus({
      id: "acct_1C",
      details_submitted: false,
      requirements: { disabled_reason: "requirements.past_due" },
    }),
  ).toBe("pending");

  const account = await Effect.runPromise(
    createExpressAccount(connect, {
      userId: "puller-1",
      email: "puller@example.com",
    }),
  );

  expect(account).toEqual({ accountId: "acct_1TestPuller001", payoutStatus: "pending" });

  const link = await Effect.runPromise(
    createOnboardingLink(connect, {
      accountId: account.accountId,
      origin: "https://junkyardindex.com",
    }),
  );

  expect(link).toBe("https://connect.stripe.com/express/onboarding/test");

  const bountyId = "11111111-1111-4111-8111-111111111111";

  const checkout = await Effect.runPromise(
    createEscrowCheckoutSession(connect, {
      bountyId,
      attempt: "1766600000000000",
      partName: "Adaptive LED Headlight",
      vehicleLabel: "2018 BMW 330i",
      buyerEmail: "buyer@example.com",
      bountyCents: 20_000,
      shippingCents: 3500,
      platformFeeCents: 3000,
      pullerPayoutCents: 20_500,
      deliveryMethod: "ship",
      origin: "https://junkyardindex.com",
    }),
  );

  expect(checkout.sessionId).toBe("cs_test_bounty_001");
  // Slower methods settle days later through an event the bounty flow does not handle.

  const checkoutFields = new URLSearchParams(
    calls.find((c) => c.path === "checkout/sessions")?.body,
  );

  expect(checkoutFields.get("allowed_payment_method_types[0]")).toBe("card");
  expect(checkoutFields.has("allowed_payment_method_types[1]")).toBe(false);
  // Blocking prepaid cards is for subscriptions only.
  expect([...checkoutFields.keys()].some((name) => name.includes("restrictions"))).toBe(false);
  // Link adds its own bank and pay-later options to a card-only page.
  expect(checkoutFields.get("wallet_options[link][display]")).toBe("never");
  expect(calls.find((c) => c.path === "checkout/sessions")?.body).toContain(
    "payment_intent_data%5Btransfer_group%5D=bounty_" + bountyId,
  );

  const transferId = await Effect.runPromise(
    releasePullerTransfer(connect, {
      bountyId,
      destinationAccountId: "acct_1TestPuller001",
      amountCents: 20_500,
      paymentIntentId: "pi_test_001",
    }),
  );

  expect(transferId).toBe("tr_test_001");
  expect(calls.find((c) => c.path === "transfers")?.body).toContain(
    "source_transaction=ch_test_001",
  );

  const refundId = await Effect.runPromise(
    refundEscrowPayment(connect, { bountyId, paymentIntentId: "pi_test_001" }),
  );

  expect(refundId).toBe("re_test_001");

  const nowSec = Math.floor(Date.now() / 1000);

  const fundedPayload = JSON.stringify({
    type: "checkout.session.completed",
    livemode: false,
    account: null,
    data: {
      object: {
        payment_status: "paid",
        payment_intent: "pi_test_001",
        metadata: { jyi_flow: "bounty_escrow", jyi_bounty_id: bountyId },
      },
    },
  });

  const sig = signStripeWebhook(fundedPayload, "whsec_mock_secret", nowSec);

  const parsed = await Effect.runPromise(
    verifyBountyConnectWebhook(connect, new TextEncoder().encode(fundedPayload), sig),
  );

  expect(parsed).toEqual({
    kind: "checkout_funded",
    bountyId,
    paymentIntentId: "pi_test_001",
  });

  const expiredSig = signStripeWebhook(fundedPayload, "whsec_mock_secret", nowSec - 600);

  const rejected = await Effect.runPromise(
    verifyBountyConnectWebhook(connect, new TextEncoder().encode(fundedPayload), expiredSig).pipe(
      Effect.result,
    ),
  );

  expect(Result.isFailure(rejected)).toBe(true);

  const failingConnect: BountyStripeConnect = {
    ...connect,
    transport: async () =>
      Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "account_invalid",
            message: "Connect onboarding is not enabled on this platform account",
          },
        },
        { status: 403 },
      ),
  };

  const failedAccount = await Effect.runPromise(
    createExpressAccount(failingConnect, {
      userId: "puller-2",
      email: "puller2@example.com",
    }).pipe(Effect.result),
  );

  expect(Result.isFailure(failedAccount)).toBe(true);

  if (Result.isFailure(failedAccount)) {
    expect(failedAccount.failure).toBeInstanceOf(BountyStripeError);

    if (failedAccount.failure instanceof BountyStripeError) {
      expect(failedAccount.failure.operation).toBe("accounts");
      expect(failedAccount.failure.status).toBe(403);
      expect(failedAccount.failure.type).toBe("invalid_request_error");
      expect(failedAccount.failure.code).toBe("account_invalid");
      expect(failedAccount.failure.detail).toBe(
        "HTTP 403: Connect onboarding is not enabled on this platform account",
      );
      expect(failedAccount.failure.detail).not.toContain("sk_test_mock_key");
    }
  }
});

test("escrow store enforces full Stripe Connect lifecycle and funded cancellation refunds", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;

      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES
          ('buyer-1', 'Rob M.', 'rob@example.com', true, now(), now()),
          ('puller-1', 'Sam P.', 'sam@example.com', true, now(), now())`;

      const geo = () =>
        Effect.succeed({ city: "Austin", stateAbbr: "TX", lat: 30.27, lng: -97.74 });

      yield* mutateBounty(
        "puller-1",
        "Sam P.",
        {
          action: "save_puller_profile",
          displayName: "Sam P.",
          homeZip: "78701",
          metroArea: "Austin, TX",
          frequentYards: "Wrench-A-Part Austin",
          canShip: true,
        },
        geo,
      );

      const initialPuller = yield* readPullerStripeAccount("puller-1");
      expect(initialPuller.stripeAccountId).toBeNull();
      expect(initialPuller.payoutStatus).toBe("not_started");

      yield* savePullerStripeAccount("puller-1", "acct_1PullerAustin", "pending");
      yield* updatePullerPayoutStatusByAccount("acct_1PullerAustin", "enabled");

      const syncedPuller = yield* readPullerStripeAccount("puller-1");
      expect(syncedPuller.payoutStatus).toBe("enabled");

      const created = yield* mutateBounty(
        "buyer-1",
        "Rob M.",
        {
          action: "create_bounty",
          partName: "Rear differential assembly",
          yearMin: 2015,
          yearMax: 2018,
          make: "Ford",
          model: "F-150",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 20_000,
          shippingCents: 5000,
        },
        geo,
      );

      yield* mutateBounty(
        "puller-1",
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: created.id,
          offerCents: 20_000,
          shippingCents: 5000,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        geo,
      );

      const [offer] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(yield* sql`SELECT id::text AS id FROM bounties.offer LIMIT 1`);

      if (!offer) throw new Error("Expected offer row");

      yield* mutateBounty(
        "buyer-1",
        "Rob M.",
        {
          action: "accept_offer",
          bountyId: created.id,
          offerId: offer.id,
          seenOffer: {
            offerCents: 20_000,
            shippingCents: 5000,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        geo,
      );

      const checkout = yield* prepareEscrowCheckout("buyer-1", created.id);
      expect(checkout.platformFeeCents).toBe(3000);
      expect(checkout.pullerPayoutCents).toBe(22_000);

      yield* abandonCheckout(created.id, checkout.attempt);
      yield* prepareEscrowCheckout("buyer-1", created.id);

      const funded = yield* markEscrowFunded(created.id, "pi_test_escrow_1");
      expect(funded?.newlyFunded).toBe(true);
      expect(funded?.pullerPayoutCents).toBe(22_000);

      // Idempotent second webhook delivery
      const dupFunded = yield* markEscrowFunded(created.id, "pi_test_escrow_1");
      expect(dupFunded?.newlyFunded).toBe(false);

      const refundCandidate = yield* readRefundCandidate(created.id);
      expect(refundCandidate?.paymentIntentId).toBe("pi_test_escrow_1");

      yield* mutateBounty(
        "puller-1",
        "Sam P.",
        {
          action: "submit_proof",
          bountyId: created.id,
          proofPhotoUrl:
            "/api/inventory-photos/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        geo,
      );

      yield* mutateBounty(
        "puller-1",
        "Sam P.",
        {
          action: "submit_tracking",
          bountyId: created.id,
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        },
        geo,
      );

      yield* mutateBounty(
        "buyer-1",
        "Rob M.",
        { action: "confirm_delivery", bountyId: created.id },
        geo,
      );

      const ready = yield* readPayoutReleaseCandidate(created.id, "puller-1");
      expect(ready.kind).toBe("ready");

      if (ready.kind === "ready") {
        expect(ready.amountCents).toBe(22_000);
        expect(ready.destinationAccountId).toBe("acct_1PullerAustin");
      }

      yield* recordPayoutReleased(created.id, "tr_test_release_1");

      const afterRelease = yield* readPayoutReleaseCandidate(created.id, "puller-1");
      expect(afterRelease).toEqual({
        kind: "already_released",
        transferId: "tr_test_release_1",
      });

      // Verify refunded path on a separate funded bounty
      const b2 = yield* mutateBounty(
        "buyer-1",
        "Rob M.",
        {
          action: "create_bounty",
          partName: "Gauge cluster",
          yearMin: 2012,
          yearMax: 2014,
          make: "Honda",
          model: "Civic",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 10_000,
          shippingCents: 2000,
        },
        geo,
      );

      yield* mutateBounty(
        "puller-1",
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: b2.id,
          offerCents: 10_000,
          shippingCents: 2000,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        geo,
      );

      const [o2] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(yield* sql`SELECT id::text AS id FROM bounties.offer WHERE bounty_id = ${b2.id}::uuid`);

      if (!o2) throw new Error("Expected second offer row");

      yield* mutateBounty(
        "buyer-1",
        "Rob M.",
        {
          action: "accept_offer",
          bountyId: b2.id,
          offerId: o2.id,
          seenOffer: {
            offerCents: 10_000,
            shippingCents: 2000,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        geo,
      );
      yield* prepareEscrowCheckout("buyer-1", b2.id);
      yield* markEscrowFunded(b2.id, "pi_test_refund_2");
      yield* markEscrowRefundedByBounty(b2.id);

      const [row2] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ escrow_status: Schema.String })),
      )(yield* sql`SELECT escrow_status FROM bounties.bounty WHERE id = ${b2.id}::uuid`);

      expect(row2?.escrow_status).toBe("refunded");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});
