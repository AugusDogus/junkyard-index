import { createYardPoints } from "@junkyard-index/search/yard-point";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { createHmac } from "node:crypto";
import { ConfigProvider, Effect, Layer, Logger, ManagedRuntime, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Stage } from "alchemy/Stage";
import { telemetryBindings } from "../../alchemy.telemetry.ts";
import { handleLiveAuthRequest, type LiveAuthConfig } from "../account/auth-handler.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import {
  claimPullerStripeOnboarding,
  markEscrowFunded,
  prepareEscrowCheckout,
  readPayoutReleaseCandidate,
  readPullerStripeAccount,
  savePullerStripeAccount,
  updatePullerPayoutStatusByAccount,
} from "./escrow-store.ts";
import {
  CONNECT_ONBOARDING_UNAVAILABLE_MESSAGE,
  receiveBountyStripeWebhook,
  releaseBountyPayout,
  startBountyEscrowCheckout,
  startPullerConnectOnboarding,
  syncPullerConnectStatus,
} from "./service.ts";
import { mutateBounty } from "./store.ts";
import {
  bountyConnectWebhookSecretKey,
  bountyStripeConnectKey,
  checkBountyStripeConnectReadiness,
} from "./stripe-connect.ts";

const ORIGIN = "https://junkyardindex.com";
const AUTH_SECRET_VALUE = "test-auth-secret-0123456789abcdef0123456789abcdef";
const AUTH_SECRET = Redacted.make(AUTH_SECRET_VALUE);
const STRIPE_SECRET = "sk_test_connect_error_logging_secret_987654";
const WEBHOOK_SECRET = "whsec_connect_error_logging_secret_123456";
const CONNECT_WEBHOOK_SECRET = "whsec_connect_endpoint_secret_654321";
const OPS_WEBHOOK_SECRET = "ops_webhook_test_secret_000000";
const BUYER_EMAIL = "buyer-connect-logging@example.invalid";
const PULLER_EMAIL = "puller-connect-logging@example.invalid";

const authConfig: LiveAuthConfig = {
  previewMode: false,
  secret: AUTH_SECRET,
  discordClientId: "fixture",
  discordClientSecret: Redacted.make("fixture"),
  nightmailApiKey: Redacted.make(""),
  nightmailFromEmail: "alerts@example.invalid",
  nightmailBaseUrl: "https://mail.example.invalid",
};

const stubGeo = () => Effect.succeed({ city: "Austin", stateAbbr: "TX", lat: 30.27, lng: -97.74 });

const db = ManagedRuntime.make(PgliteClient.layer());
const originalFetch = globalThis.fetch;

let sentrySink: ReturnType<typeof Bun.serve> | null = null;
let sentryEnvelopes: string[] = [];
let opsWebhookPayloads: string[] = [];

let stripeHandler: (url: URL, init?: RequestInit) => Response = () =>
  new Response("unexpected stripe call", { status: 500 });

interface CapturedLog {
  readonly level: string;
  readonly serialized: string;
}

let capturedLogs: CapturedLog[] = [];
let telemetryConfig: Record<string, string> = {};
let configLayer: Layer.Layer<never> = Layer.empty;

const testLoggerLayer = Logger.layer([
  Logger.make(({ logLevel, message }) => {
    capturedLogs.push({
      level: String(logLevel),
      serialized: JSON.stringify(message),
    });
  }),
]);

function makeConfigLayer(overrides?: { readonly connectWebhookSecret?: string | null }) {
  const secretPayload = {
    secretKey: STRIPE_SECRET,
    webhookSecret: WEBHOOK_SECRET,
    enabled: true,
  };

  const connectWebhookSecret =
    overrides?.connectWebhookSecret === null
      ? undefined
      : (overrides?.connectWebhookSecret ?? CONNECT_WEBHOOK_SECRET);

  return ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ...telemetryConfig,
      JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/webhook",
      JUNKYARD_OPS_WEBHOOK_SECRET: OPS_WEBHOOK_SECRET,
      [bountyStripeConnectKey]: JSON.stringify(secretPayload),
      ...(connectWebhookSecret !== undefined
        ? { [bountyConnectWebhookSecretKey]: connectWebhookSecret }
        : undefined),
      JUNKYARD_PRODUCTION_WRITES: "false",
    }),
  );
}

function signWebhook(payload: string, secret: string, nowSec: number): string {
  const digest = createHmac("sha256", secret).update(`${nowSec}.${payload}`).digest("hex");

  return `t=${nowSec},v1=${digest}`;
}

function assertNoSecrets(text: string, cookie: string) {
  expect(text).not.toContain(STRIPE_SECRET);
  expect(text).not.toContain(WEBHOOK_SECRET);
  expect(text).not.toContain(CONNECT_WEBHOOK_SECRET);
  expect(text).not.toContain(AUTH_SECRET_VALUE);
  expect(text).not.toContain(BUYER_EMAIL);
  expect(text).not.toContain(PULLER_EMAIL);

  for (const part of cookie.split(";")) {
    const token = part.split("=")[1]?.trim();

    if (token && token.length >= 8) {
      expect(text).not.toContain(token);
    }
  }
}

async function signUp(email: string, name: string) {
  const response = await db.runPromise(
    handleLiveAuthRequest(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({
          email,
          password: crypto.randomUUID(),
          name,
          termsVersion: AuthPage.termsVersion,
        }),
      }),
      authConfig,
    ),
  );

  expect(response.status).toBe(200);

  const cookie = response.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");

  const [row] = await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))(
        yield* sql`SELECT id FROM auth."user" WHERE email = ${email}`,
      );
    }),
  );

  if (!row) throw new Error(`Expected user row for ${email}`);

  return { id: row.id, email, cookie };
}

async function saveProfile(userId: string) {
  await db.runPromise(
    mutateBounty(
      userId,
      "Sam P.",
      {
        action: "save_puller_profile",
        displayName: "Sam P.",
        homeZip: "78701",
        metroArea: "Austin, TX",
        frequentYards: "Wrench-A-Part Austin",
        canShip: true,
      },
      stubGeo,
    ),
  );
}

beforeAll(async () => {
  await db.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
    }),
  );

  sentrySink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      sentryEnvelopes.push(await request.text());

      return Response.json({});
    },
  });

  telemetryConfig = await Effect.runPromise(
    telemetryBindings.pipe(
      Effect.provideService(Stage, "verification"),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            JUNKYARD_TELEMETRY_ENABLED: "true",
            JUNKYARD_TELEMETRY_RELEASE: "test-bounty-connect",
            JUNKYARD_TELEMETRY_LOCAL_PORT: String(sentrySink.port),
          }),
        ),
      ),
    ),
  );

  configLayer = makeConfigLayer();
});

beforeEach(async () => {
  sentryEnvelopes = [];
  opsWebhookPayloads = [];
  capturedLogs = [];

  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`TRUNCATE bounties.offer, bounties.bounty, bounties.puller_profile, auth.session, auth.account, auth."user" CASCADE`;
    }),
  );

  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "api.stripe.com") {
        return Promise.resolve(stripeHandler(url, init));
      }

      if (url.hostname === "ops.example.invalid") {
        opsWebhookPayloads.push(Schema.is(Schema.String)(init?.body) ? init.body : "");

        return Promise.resolve(new Response("{}", { status: 200 }));
      }

      return originalFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;

  if (sentrySink) await sentrySink.stop(true);
  await db.dispose();
});

test("startPullerConnectOnboarding logs safe Stripe diagnostics and reports to Sentry while keeping 503 response", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");

  // Expected 4xx before saving puller profile stays quiet.
  const missingProfile = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(missingProfile).toEqual({
    ok: false,
    status: 400,
    message: "Save your Local Puller Profile first before connecting Stripe Express payouts.",
  });
  expect(capturedLogs.filter((entry) => entry.level === "Error")).toHaveLength(0);
  expect(sentryEnvelopes).toHaveLength(0);

  await saveProfile(puller.id);

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "account_invalid",
            message: `Connect onboarding failed for ${PULLER_EMAIL} and encoded user%40example.com with org key sk_org_live_secret999 and Cookie: first=1; second=secret_session_tok`,
          },
        },
        { status: 400 },
      );
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: false,
    status: 503,
    message: "Could not start Stripe Connect Express onboarding right now.",
  });

  // Failure before finalize clears the pending claim back to NULL.
  const rawAfter = await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ stripe_account_id: Schema.NullOr(Schema.String) })),
      )(
        yield* sql`SELECT stripe_account_id FROM bounties.puller_profile WHERE user_id = ${puller.id}`,
      );
    }),
  );

  expect(rawAfter[0]?.stripe_account_id).toBeNull();

  const errorLogs = capturedLogs.filter((entry) => entry.level === "Error");
  expect(errorLogs).toHaveLength(1);
  const logLine = errorLogs[0]?.serialized ?? "";
  expect(logLine).toContain("account.startPullerConnectOnboarding");
  expect(logLine).toContain("BountyStripeError");
  expect(logLine).toContain('"stripeOperation":"accounts"');
  expect(logLine).toContain('"stripeStatus":400');
  expect(logLine).toContain('"stripeType":"invalid_request_error"');
  expect(logLine).toContain('"stripeCode":"account_invalid"');
  expect(logLine).toContain("HTTP 400: Connect onboarding failed");
  expect(logLine).toContain("[redacted-email]");
  expect(logLine).toContain("[redacted-stripe-secret]");
  expect(logLine).toContain("[redacted-cookie]");
  expect(logLine).not.toContain("user%40example.com");
  expect(logLine).not.toContain("sk_org_live_secret999");
  expect(logLine).not.toContain("secret_session_tok");
  assertNoSecrets(logLine, puller.cookie);

  expect(sentryEnvelopes).toHaveLength(1);
  const envelope = sentryEnvelopes[0] ?? "";
  expect(envelope).toContain("account.startPullerConnectOnboarding");
  expect(envelope).toContain("BountyStripeError");
  expect(envelope).toContain('"stripe_status":"400"');
  expect(envelope).toContain('"stripe_type":"invalid_request_error"');
  expect(envelope).toContain('"stripe_code":"account_invalid"');
  expect(envelope).not.toContain("Connect onboarding failed");
  assertNoSecrets(envelope, puller.cookie);
});

test("startPullerConnectOnboarding recovers from idempotent-replayed errors with a fresh key and never creates duplicates", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  const postKeys: string[] = [];

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      postKeys.push(key);

      if (postKeys.length === 1) {
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message:
                "Creating live connected accounts requires an approved Connect platform setup.",
            },
          },
          { status: 400, headers: { "idempotent-replayed": "true" } },
        );
      }

      return Response.json({
        id: "acct_1RecoveredExpress",
        details_submitted: false,
        payouts_enabled: false,
      });
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      return Response.json({ url: "https://connect.stripe.com/express/onboarding/recovered" });
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/recovered",
  });
  expect(postKeys).toHaveLength(2);
  expect(postKeys[0]).toBe(`jyi-bounty-acct:${puller.id}`);
  expect(postKeys[1]).toBe(`jyi-bounty-acct:${puller.id}:v2`);

  const saved = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(saved.stripeAccountId).toBe("acct_1RecoveredExpress");
});

test("two-click timeout after replayed refusal uses deterministic :v2 key and creates at most 1 Express account", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  let createdCount = 0;
  let v2Attempts = 0;
  const createdByKey = new Map<string, string>();
  const postKeys: string[] = [];

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      // Simulate Stripe list not yet indexing the account created on a dropped response.
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      postKeys.push(key);

      if (key === `jyi-bounty-acct:${puller.id}`) {
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message:
                "Creating live connected accounts requires an approved Connect platform setup.",
            },
          },
          { status: 400, headers: { "idempotent-replayed": "true" } },
        );
      }

      if (key === `jyi-bounty-acct:${puller.id}:v2`) {
        v2Attempts += 1;
        let accountId = createdByKey.get(key);

        if (!accountId) {
          createdCount += 1;
          accountId = `acct_1Deterministic${createdCount}`;
          createdByKey.set(key, accountId);
        }

        if (v2Attempts === 1) {
          throw new Error("connection reset after Stripe created account");
        }

        return Response.json(
          {
            id: accountId,
            details_submitted: false,
            payouts_enabled: false,
          },
          { headers: { "idempotent-replayed": "true" } },
        );
      }

      return new Response("unexpected key " + key, { status: 500 });
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      return Response.json({ url: "https://connect.stripe.com/express/onboarding/deterministic" });
    }

    return new Response("unexpected", { status: 500 });
  };

  // Click 1: base key replays 400, retries :v2, Stripe creates acct_1Deterministic1 then drops reply.
  const firstClick = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(firstClick).toEqual({
    ok: false,
    status: 503,
    message: "Could not start Stripe Connect Express onboarding right now.",
  });
  expect(createdCount).toBe(1);

  // Click 2: base key still replays 400, advances deterministically to :v2 (replaying acct_1Deterministic1).
  const secondClick = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(secondClick).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/deterministic",
  });
  expect(createdCount).toBe(1);
  expect(postKeys).toEqual([
    `jyi-bounty-acct:${puller.id}`,
    `jyi-bounty-acct:${puller.id}:v2`,
    `jyi-bounty-acct:${puller.id}`,
    `jyi-bounty-acct:${puller.id}:v2`,
  ]);

  const saved = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(saved.stripeAccountId).toBe("acct_1Deterministic1");
});

test("startPullerConnectOnboarding recovers from idempotency_error after display-name edit on :v2", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  const postKeys: string[] = [];

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      postKeys.push(key);

      if (key === `jyi-bounty-acct:${puller.id}`) {
        return Response.json(
          {
            error: {
              type: "idempotency_error",
              message:
                "Keys for idempotent requests can only be used with the same parameters they were first used with.",
            },
          },
          { status: 400 },
        );
      }

      return Response.json({
        id: "acct_1EditedNameOk",
        details_submitted: false,
        payouts_enabled: false,
      });
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      return Response.json({ url: "https://connect.stripe.com/express/onboarding/edited-name" });
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/edited-name",
  });
  expect(postKeys).toEqual([`jyi-bounty-acct:${puller.id}`, `jyi-bounty-acct:${puller.id}:v2`]);
});

test("startPullerConnectOnboarding does not advance to :v2 on HTTP 409 idempotency_error and omits jyi_display_name", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  const postKeys: string[] = [];
  const bodies: string[] = [];

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      postKeys.push(new Headers(init.headers).get("idempotency-key") ?? "");
      bodies.push(init.body instanceof URLSearchParams ? init.body.toString() : "");

      return Response.json(
        {
          error: {
            type: "idempotency_error",
            message: "There is currently another in-progress request using this idempotent key.",
          },
        },
        { status: 409 },
      );
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: false,
    status: 503,
    message: "Could not start Stripe Connect Express onboarding right now.",
  });
  expect(postKeys).toEqual([`jyi-bounty-acct:${puller.id}`]);
  expect(bodies[0]).not.toContain("jyi_display_name");
});

test("startPullerConnectOnboarding safety-belt re-check on idempotent-replayed error reuses discovered account without a second POST", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  let getCount = 0;
  let postCount = 0;

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      getCount += 1;

      if (getCount === 1) {
        return Response.json({ data: [], has_more: false });
      }

      return Response.json({
        data: [
          {
            id: "acct_1SafetyBeltFound",
            details_submitted: false,
            payouts_enabled: false,
            metadata: { jyi_user_id: puller.id },
          },
        ],
        has_more: false,
      });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      postCount += 1;

      return Response.json(
        { error: { type: "invalid_request_error", message: "Cached failure" } },
        { status: 400, headers: { "idempotent-replayed": "true" } },
      );
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      return Response.json({ url: "https://connect.stripe.com/express/onboarding/safety-belt" });
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/safety-belt",
  });
  expect(getCount).toBe(2);
  expect(postCount).toBe(1);

  const saved = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(saved.stripeAccountId).toBe("acct_1SafetyBeltFound");
});

test("startPullerConnectOnboarding deduplicates via paginated metadata lookup and finalizes before creating onboarding link", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  let createCalls = 0;
  let linkCalls = 0;

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      if (!url.searchParams.has("starting_after")) {
        return Response.json({
          data: [{ id: "acct_1OtherUser", metadata: { jyi_user_id: "someone-else" } }],
          has_more: true,
        });
      }

      expect(url.searchParams.get("starting_after")).toBe("acct_1OtherUser");

      return Response.json({
        data: [
          {
            id: "acct_1ExistingPuller",
            details_submitted: false,
            payouts_enabled: false,
            metadata: { jyi_user_id: puller.id },
          },
        ],
        has_more: false,
      });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      createCalls += 1;

      return new Response("should not create", { status: 500 });
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      linkCalls += 1;

      if (linkCalls === 1) {
        return Response.json(
          { error: { type: "api_error", message: "Transient account link outage" } },
          { status: 500 },
        );
      }

      return Response.json({ url: "https://connect.stripe.com/express/onboarding/reused" });
    }

    return new Response("unexpected", { status: 500 });
  };

  // First attempt discovers acct_1ExistingPuller, finalizes it in DB, then fails on account_links.
  const first = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(first).toEqual({
    ok: false,
    status: 503,
    message: "Could not start Stripe Connect Express onboarding right now.",
  });
  expect(createCalls).toBe(0);

  // Account was finalized before account_links ran, so second attempt skips list & create entirely.
  const saved = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(saved.stripeAccountId).toBe("acct_1ExistingPuller");

  const second = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(second).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/reused",
  });
  expect(createCalls).toBe(0);
  expect(linkCalls).toBe(2);
});

test("single-flight pending onboarding claim blocks concurrent requests and is never treated as a real acct ID", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  const buyer = await signUp(BUYER_EMAIL, "Rob Buyer");
  await saveProfile(puller.id);

  // Acquire an active 60s lease claim directly.
  const claim = await db.runPromise(
    claimPullerStripeOnboarding(puller.id, "active-claim-1", 60_000),
  );

  expect(claim.kind).toBe("claimed");

  let stripeCalls = 0;

  stripeHandler = () => {
    stripeCalls += 1;

    return new Response("unexpected", { status: 500 });
  };

  // Concurrent startPullerConnectOnboarding returns 409 without touching Stripe.
  const concurrent = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(concurrent).toEqual({
    ok: false,
    status: 409,
    message: "Stripe payout setup is already starting. Wait a few seconds and try again.",
  });
  expect(stripeCalls).toBe(0);
  expect(capturedLogs.filter((entry) => entry.level === "Error")).toHaveLength(0);
  expect(sentryEnvelopes).toHaveLength(0);

  // Readers must treat pending:... as null / not_started / puller_not_onboarded.
  const profile = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(profile.stripeAccountId).toBeNull();

  const synced = await db.runPromise(
    syncPullerConnectStatus(puller.cookie, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(synced).toEqual({ ok: true, payoutStatus: "not_started" });
  expect(stripeCalls).toBe(0);

  await db.runPromise(
    updatePullerPayoutStatusByAccount("pending:active-claim-1:9999999999999", "enabled"),
  );

  const afterGuard = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(afterGuard.payoutStatus).toBe("not_started");

  // Also verify classifyPayoutRow / readPayoutReleaseCandidate treats pending:... as puller_not_onboarded.
  const bountyId = await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const created = yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "create_bounty",
          partName: "Alternator",
          yearMin: 2018,
          yearMax: 2019,
          make: "Toyota",
          model: "Camry",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 15_000,
          shippingCents: 2500,
        },
        stubGeo,
      );

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: created.id,
          offerCents: 15_000,
          shippingCents: 2500,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        stubGeo,
      );

      const [offer] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(
        yield* sql`SELECT id::text AS id FROM bounties.offer WHERE bounty_id = ${created.id}::uuid`,
      );

      if (!offer) throw new Error("Expected offer");

      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "accept_offer",
          bountyId: created.id,
          offerId: offer.id,
          seenOffer: {
            offerCents: 15_000,
            shippingCents: 2500,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        stubGeo,
      );
      yield* prepareEscrowCheckout(buyer.id, created.id);
      yield* markEscrowFunded(created.id, "pi_pending_claim_test");
      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_proof",
          bountyId: created.id,
          proofPhotoUrl:
            "/api/inventory-photos/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        stubGeo,
      );
      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_tracking",
          bountyId: created.id,
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        },
        stubGeo,
      );
      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        { action: "confirm_delivery", bountyId: created.id },
        stubGeo,
      );

      return created.id;
    }),
  );

  const candidate = await db.runPromise(readPayoutReleaseCandidate(bountyId, puller.id));
  expect(candidate).toEqual({ kind: "puller_not_onboarded" });

  // An expired claim can be taken over cleanly.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`UPDATE bounties.puller_profile
        SET stripe_account_id = 'pending:stale-token:1'
        WHERE user_id = ${puller.id}`;
    }),
  );

  const reclaimed = await db.runPromise(
    claimPullerStripeOnboarding(puller.id, "fresh-claim-2", 60_000),
  );

  expect(reclaimed.kind).toBe("claimed");
});

test("startPullerConnectOnboarding returns non-503 unavailable notice on platform-not-ready errors and recovers on next click once approved", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);

  let approved = false;

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/accounts" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/accounts" && init?.method === "POST") {
      if (!approved) {
        return Response.json(
          {
            error: {
              type: "invalid_request_error",
              message:
                "Creating live connected accounts requires an approved Connect platform setup.",
            },
          },
          { status: 400 },
        );
      }

      return Response.json({
        id: "acct_1ApprovedAfterWait",
        details_submitted: false,
        payouts_enabled: false,
      });
    }

    if (url.pathname === "/v1/account_links" && init?.method === "POST") {
      return Response.json({ url: "https://connect.stripe.com/express/onboarding/approved" });
    }

    return new Response("unexpected", { status: 500 });
  };

  const stripeUnready = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(stripeUnready).toEqual({
    ok: true,
    unavailable: true,
    message: CONNECT_ONBOARDING_UNAVAILABLE_MESSAGE,
  });

  // Puller profile remains intact and pending claim was released.
  const profile = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(profile.displayName).toBe("Sam P.");
  expect(profile.stripeAccountId).toBeNull();

  expect(sentryEnvelopes).toHaveLength(1);
  expect(opsWebhookPayloads).toHaveLength(1);
  expect(opsWebhookPayloads[0]).toContain('"event":"bounty.connect_unready"');
  expect(opsWebhookPayloads[0]).toContain('"key":"connect_unready:onboard:');
  expect(opsWebhookPayloads[0]).toContain("approved Connect platform setup");

  // Once Stripe approves, the next click works immediately with no deploy or setting flip.
  approved = true;

  const afterApproval = await db.runPromise(
    startPullerConnectOnboarding(puller.cookie, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(afterApproval).toEqual({
    ok: true,
    url: "https://connect.stripe.com/express/onboarding/approved",
  });
});

test("checkBountyStripeConnectReadiness reports ready or emits daily connect_unready ops alert", async () => {
  // Healthy configuration + enabled Connect webhook endpoint targeting /api/webhooks/stripe-connect -> ready, zero alerts.
  stripeHandler = (url) => {
    if (url.pathname === "/v1/account") {
      return Response.json({
        id: "acct_platform",
        payouts_enabled: true,
        capabilities: { transfers: "active" },
      });
    }

    if (url.pathname === "/v1/webhook_endpoints") {
      return Response.json({
        data: [
          {
            url: "https://junkyardindex.com/api/webhooks/stripe-connect",
            status: "enabled",
            application: "ca_connect_app",
            enabled_events: ["account.updated"],
          },
          {
            url: "https://junkyardindex.com/api/webhooks/stripe-connect",
            status: "enabled",
            application: null,
            enabled_events: [
              "checkout.session.completed",
              "charge.dispute.created",
              "charge.dispute.funds_withdrawn",
            ],
          },
        ],
      });
    }

    if (url.pathname === "/v1/disputes") return Response.json({ data: [] });

    return new Response("unexpected", { status: 500 });
  };

  const healthy = await Effect.runPromise(
    checkBountyStripeConnectReadiness.pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(healthy).toEqual({ enabled: true, ready: true, reasons: [] });
  expect(opsWebhookPayloads).toHaveLength(0);

  // Restricted key lacking account + webhook_endpoints read scope (403) still passes when connectWebhookSecret is set.
  stripeHandler = (url) => {
    if (url.pathname === "/v1/account" || url.pathname === "/v1/webhook_endpoints") {
      return Response.json(
        { error: { type: "invalid_request_error", code: "more_permissions_required" } },
        { status: 403 },
      );
    }

    if (url.pathname === "/v1/disputes") return Response.json({ data: [] });

    return new Response("unexpected", { status: 500 });
  };

  const restrictedOk = await Effect.runPromise(
    checkBountyStripeConnectReadiness.pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(restrictedOk).toEqual({ enabled: true, ready: true, reasons: [] });
  expect(opsWebhookPayloads).toHaveLength(0);

  // Connect webhook pointing to an unrelated URL fails readiness check.
  stripeHandler = (url) => {
    if (url.pathname === "/v1/account") {
      return Response.json({
        id: "acct_platform",
        payouts_enabled: true,
        capabilities: { transfers: "active" },
      });
    }

    if (url.pathname === "/v1/webhook_endpoints") {
      return Response.json({
        data: [
          {
            url: "https://other.example/wrong-path",
            status: "enabled",
            application: "ca_connect_app",
            enabled_events: ["account.updated"],
          },
        ],
      });
    }

    if (url.pathname === "/v1/disputes") return Response.json({ data: [] });

    return new Response("unexpected", { status: 500 });
  };

  const wrongUrl = await Effect.runPromise(
    checkBountyStripeConnectReadiness.pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(wrongUrl.ready).toBe(false);
  expect(opsWebhookPayloads).toHaveLength(1);
  expect(opsWebhookPayloads[0]).toContain('"key":"connect_unready:cron:');
  opsWebhookPayloads = [];

  // Missing connectWebhookSecret + inactive transfers + missing Connect endpoint -> unready + ops alert.
  stripeHandler = (url) => {
    if (url.pathname === "/v1/account") {
      return Response.json({
        id: "acct_platform",
        payouts_enabled: false,
        capabilities: { transfers: "inactive" },
      });
    }

    if (url.pathname === "/v1/webhook_endpoints") {
      return Response.json({
        data: [
          {
            url: "https://junkyardindex.com/api/webhooks/stripe-connect",
            status: "enabled",
            application: null,
            enabled_events: ["checkout.session.completed"],
          },
        ],
      });
    }

    if (url.pathname === "/v1/disputes") return Response.json({ data: [] });

    return new Response("unexpected", { status: 500 });
  };

  const unready = await Effect.runPromise(
    checkBountyStripeConnectReadiness.pipe(
      Effect.provide(
        Layer.mergeAll(makeConfigLayer({ connectWebhookSecret: null }), testLoggerLayer),
      ),
    ),
  );

  expect(unready.enabled).toBe(true);
  expect(unready.ready).toBe(false);
  expect(unready.reasons.length).toBeGreaterThanOrEqual(4);
  expect(opsWebhookPayloads).toHaveLength(1);
  expect(opsWebhookPayloads[0]).toContain('"event":"bounty.connect_unready"');
  expect(opsWebhookPayloads[0]).toContain('"key":"connect_unready:cron:');
  expect(opsWebhookPayloads[0]).toContain('"source":"readiness_check"');
});

test("the readiness check says when disputes would go unnoticed, and never fails", async () => {
  const connectEndpoint = {
    url: "https://junkyardindex.com/api/webhooks/stripe-connect",
    status: "enabled",
    application: "ca_connect_app",
    enabled_events: ["account.updated", "charge.dispute.created", "charge.dispute.funds_withdrawn"],
  };

  const platformEndpoint = {
    ...connectEndpoint,
    application: null,
    enabled_events: ["checkout.session.completed"],
  };

  const check = (
    endpoints: () => Response,
    disputes: () => Response = () => Response.json({ data: [] }),
  ) => {
    stripeHandler = (url) => {
      if (url.pathname === "/v1/disputes") return disputes();

      return url.pathname === "/v1/account"
        ? Response.json({
            id: "acct_platform",
            payouts_enabled: true,
            capabilities: { transfers: "active" },
          })
        : endpoints();
    };

    return Effect.runPromise(
      checkBountyStripeConnectReadiness.pipe(
        Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
      ),
    );
  };

  // The Connect endpoint having the event is not enough: disputes happen on the platform account.
  const missing = await check(() => Response.json({ data: [connectEndpoint, platformEndpoint] }));
  expect(missing.ready).toBe(false);
  expect(missing.reasons).toEqual([
    expect.stringContaining("charge.dispute.created"),
    expect.stringContaining("charge.dispute.funds_withdrawn"),
  ]);
  expect(opsWebhookPayloads).toHaveLength(1);

  const unreadable = await check(() => new Response("down", { status: 500 }));
  expect(unreadable.reasons).toEqual(["GET /v1/webhook_endpoints failed (500)"]);

  // How the live endpoint was set up before a bank's question could become a dispute here.
  const half = await check(() =>
    Response.json({
      data: [connectEndpoint, { ...platformEndpoint, enabled_events: ["charge.dispute.created"] }],
    }),
  );

  expect(half.reasons).toEqual([expect.stringContaining("charge.dispute.funds_withdrawn")]);

  for (const events of [["charge.dispute.created", "charge.dispute.funds_withdrawn"], ["*"]])
    expect(
      await check(() =>
        Response.json({
          data: [connectEndpoint, { ...platformEndpoint, enabled_events: events }],
        }),
      ),
    ).toEqual({ enabled: true, ready: true, reasons: [] });

  // A key that may not read disputes would only show on the first one we win.
  const subscribed = () =>
    Response.json({ data: [connectEndpoint, { ...platformEndpoint, enabled_events: ["*"] }] });

  for (const [status, reply] of [
    [403, () => Response.json({ error: { type: "invalid_request_error" } }, { status: 403 })],
    [500, () => new Response("down", { status: 500 })],
  ] as const)
    expect(await check(subscribed, reply)).toEqual({
      enabled: true,
      ready: false,
      reasons: [expect.stringContaining(`GET /v1/disputes failed (${status})`)],
    });
});

test("syncPullerConnectStatus logs safe Stripe diagnostics and reports to Sentry while keeping 503 response", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);
  await db.runPromise(savePullerStripeAccount(puller.id, "acct_1SyncErrorPuller", "pending"));

  stripeHandler = (url) => {
    expect(url.pathname).toBe("/v1/accounts/acct_1SyncErrorPuller");

    return Response.json(
      {
        error: {
          type: "invalid_request_error",
          code: "more_permissions_required",
          message: "Restricted key lacks rac_account_read permission",
        },
      },
      { status: 403 },
    );
  };

  const result = await db.runPromise(
    syncPullerConnectStatus(puller.cookie, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: false,
    status: 503,
    message: "Could not refresh Stripe Connect status right now.",
  });

  const errorLogs = capturedLogs.filter((entry) => entry.level === "Error");
  expect(errorLogs).toHaveLength(1);
  const logLine = errorLogs[0]?.serialized ?? "";
  expect(logLine).toContain("account.syncPullerConnectStatus");
  expect(logLine).toContain("BountyStripeError");
  expect(logLine).toContain('"stripeStatus":403');
  expect(logLine).toContain('"stripeType":"invalid_request_error"');
  expect(logLine).toContain('"stripeCode":"more_permissions_required"');
  expect(logLine).toContain("Restricted key lacks rac_account_read permission");
  assertNoSecrets(logLine, puller.cookie);

  expect(sentryEnvelopes).toHaveLength(1);
  const envelope = sentryEnvelopes[0] ?? "";
  expect(envelope).toContain("account.syncPullerConnectStatus");
  expect(envelope).toContain("BountyStripeError");
  expect(envelope).toContain('"stripe_status":"403"');
  expect(envelope).toContain('"stripe_code":"more_permissions_required"');
  assertNoSecrets(envelope, puller.cookie);
});

test("startBountyEscrowCheckout logs safe Stripe diagnostics and reports to Sentry while keeping 503 response", async () => {
  const buyer = await signUp(BUYER_EMAIL, "Rob Buyer");
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");

  const bountyId = await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "save_puller_profile",
          displayName: "Sam P.",
          homeZip: "78701",
          metroArea: "Austin, TX",
          frequentYards: "Wrench-A-Part Austin",
          canShip: true,
        },
        stubGeo,
      );

      const created = yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "create_bounty",
          partName: "Adaptive LED Headlight",
          yearMin: 2016,
          yearMax: 2018,
          make: "BMW",
          model: "330i",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 20_000,
          shippingCents: 3500,
        },
        stubGeo,
      );

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: created.id,
          offerCents: 20_000,
          shippingCents: 3500,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        stubGeo,
      );

      const [offer] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(
        yield* sql`SELECT id::text AS id FROM bounties.offer WHERE bounty_id = ${created.id}::uuid`,
      );

      if (!offer) throw new Error("Expected offer row");

      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "accept_offer",
          bountyId: created.id,
          offerId: offer.id,
          seenOffer: {
            offerCents: 20_000,
            shippingCents: 3500,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        stubGeo,
      );

      return created.id;
    }),
  );

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/checkout/sessions" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [], has_more: false });
    }

    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid_empty",
            message: `Checkout rejected for ${BUYER_EMAIL}`,
          },
        },
        { status: 400 },
      );
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    startBountyEscrowCheckout(buyer.cookie, bountyId, ORIGIN, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: false,
    status: 503,
    message: "Could not open the payment page right now.",
  });

  const errorLogs = capturedLogs.filter((entry) => entry.level === "Error");
  expect(errorLogs).toHaveLength(1);
  const logLine = errorLogs[0]?.serialized ?? "";
  expect(logLine).toContain("account.startBountyEscrowCheckout");
  expect(logLine).toContain("BountyStripeError");
  expect(logLine).toContain('"stripeOperation":"checkout/sessions"');
  expect(logLine).toContain('"stripeStatus":400');
  expect(logLine).toContain('"stripeType":"invalid_request_error"');
  expect(logLine).toContain('"stripeCode":"parameter_invalid_empty"');
  expect(logLine).toContain("[redacted-email]");
  assertNoSecrets(logLine, buyer.cookie);

  expect(sentryEnvelopes).toHaveLength(1);
  const envelope = sentryEnvelopes[0] ?? "";
  expect(envelope).toContain("account.startBountyEscrowCheckout");
  expect(envelope).toContain("BountyStripeError");
  expect(envelope).toContain('"stripe_status":"400"');
  expect(envelope).toContain('"stripe_code":"parameter_invalid_empty"');
  assertNoSecrets(envelope, buyer.cookie);
});

test("releaseBountyPayout logs safe Stripe diagnostics and reports to Sentry while keeping 503 response", async () => {
  const buyer = await signUp(BUYER_EMAIL, "Rob Buyer");
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");

  const bountyId = await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "save_puller_profile",
          displayName: "Sam P.",
          homeZip: "78701",
          metroArea: "Austin, TX",
          frequentYards: "Wrench-A-Part Austin",
          canShip: true,
        },
        stubGeo,
      );
      yield* savePullerStripeAccount(puller.id, "acct_1ReleaseErrorPuller", "enabled");

      const created = yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "create_bounty",
          partName: "Rear Differential",
          yearMin: 2015,
          yearMax: 2018,
          make: "Ford",
          model: "F-150",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 20_000,
          shippingCents: 3500,
        },
        stubGeo,
      );

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: created.id,
          offerCents: 20_000,
          shippingCents: 3500,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        stubGeo,
      );

      const [offer] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(
        yield* sql`SELECT id::text AS id FROM bounties.offer WHERE bounty_id = ${created.id}::uuid`,
      );

      if (!offer) throw new Error("Expected offer row");

      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "accept_offer",
          bountyId: created.id,
          offerId: offer.id,
          seenOffer: {
            offerCents: 20_000,
            shippingCents: 3500,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        stubGeo,
      );
      yield* prepareEscrowCheckout(buyer.id, created.id);
      yield* markEscrowFunded(created.id, "pi_release_error_1");

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_proof",
          bountyId: created.id,
          proofPhotoUrl:
            "/api/inventory-photos/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        stubGeo,
      );
      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_tracking",
          bountyId: created.id,
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        },
        stubGeo,
      );
      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        { action: "confirm_delivery", bountyId: created.id },
        stubGeo,
      );

      return created.id;
    }),
  );

  stripeHandler = (url, init) => {
    if (url.pathname === "/v1/transfers" && (init?.method ?? "GET") === "GET") {
      return Response.json({ data: [] });
    }

    if (url.pathname === "/v1/accounts/acct_1ReleaseErrorPuller") {
      return Response.json({
        id: "acct_1ReleaseErrorPuller",
        details_submitted: true,
        payouts_enabled: true,
        capabilities: { transfers: "active" },
      });
    }

    if (url.pathname === "/v1/payment_intents/pi_release_error_1") {
      return Response.json({
        id: "pi_release_error_1",
        latest_charge: {
          id: "ch_release_error_1",
          amount: 23_500,
          amount_refunded: 0,
          disputed: false,
        },
      });
    }

    if (url.pathname === "/v1/transfers" && init?.method === "POST") {
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "insufficient_capabilities_for_transfer",
            message: "Destination account lacks active transfers capability",
          },
        },
        { status: 400 },
      );
    }

    return new Response("unexpected", { status: 500 });
  };

  const result = await db.runPromise(
    releaseBountyPayout(puller.cookie, bountyId, AUTH_SECRET).pipe(
      Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer)),
    ),
  );

  expect(result).toEqual({
    ok: false,
    status: 503,
    message: "Could not release bounty payout right now.",
  });

  const errorLogs = capturedLogs.filter((entry) => entry.level === "Error");
  expect(errorLogs.length).toBeGreaterThanOrEqual(1);

  const serviceLog = errorLogs.find((entry) =>
    entry.serialized.includes("Bounty Stripe Connect operation failed"),
  );

  expect(serviceLog).toBeDefined();
  const logLine = serviceLog?.serialized ?? "";
  expect(logLine).toContain("account.releaseBountyPayout");
  expect(logLine).toContain("BountyStripeError");
  expect(logLine).toContain('"stripeOperation":"transfers"');
  expect(logLine).toContain('"stripeStatus":400');
  expect(logLine).toContain('"stripeType":"invalid_request_error"');
  expect(logLine).toContain('"stripeCode":"insufficient_capabilities_for_transfer"');
  expect(logLine).toContain("Destination account lacks active transfers capability");
  assertNoSecrets(logLine, puller.cookie);

  expect(sentryEnvelopes).toHaveLength(1);
  const envelope = sentryEnvelopes[0] ?? "";
  expect(envelope).toContain("account.releaseBountyPayout");
  expect(envelope).toContain("BountyStripeError");
  expect(envelope).toContain('"stripe_status":"400"');
  expect(envelope).toContain('"stripe_code":"insufficient_capabilities_for_transfer"');
  assertNoSecrets(envelope, puller.cookie);
});

test("receiveBountyStripeWebhook verifies dual secrets, handles Connect account.updated, stays silent on bad sig 400, and logs 500s", async () => {
  const puller = await signUp(PULLER_EMAIL, "Sam Puller");
  await saveProfile(puller.id);
  await db.runPromise(savePullerStripeAccount(puller.id, "acct_1DualWebhookPuller", "pending"));

  const nowSec = Math.floor(Date.now() / 1000);

  // Connect webhook account.updated signed with connectWebhookSecret updates puller payout_status.
  const accountUpdatedPayload = JSON.stringify({
    type: "account.updated",
    livemode: false,
    account: "acct_1DualWebhookPuller",
    data: {
      object: {
        id: "acct_1DualWebhookPuller",
        details_submitted: true,
        payouts_enabled: true,
        capabilities: { transfers: "active" },
      },
    },
  });

  const connectStatus = await db.runPromise(
    receiveBountyStripeWebhook(
      new TextEncoder().encode(accountUpdatedPayload).buffer,
      signWebhook(accountUpdatedPayload, CONNECT_WEBHOOK_SECRET, nowSec),
    ).pipe(Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer))),
  );

  expect(connectStatus).toBe(200);
  const updatedPuller = await db.runPromise(readPullerStripeAccount(puller.id));
  expect(updatedPuller.payoutStatus).toBe("enabled");

  // Spoofed platform checkout.session.completed carrying top-level Connect `account` is ignored.
  const spoofedCheckoutPayload = JSON.stringify({
    type: "checkout.session.completed",
    livemode: false,
    account: "acct_1DualWebhookPuller",
    data: {
      object: {
        payment_status: "paid",
        payment_intent: "pi_spoofed_1",
        metadata: {
          jyi_flow: "bounty_escrow",
          jyi_bounty_id: "11111111-1111-4111-8111-111111111111",
        },
      },
    },
  });

  const spoofedStatus = await db.runPromise(
    receiveBountyStripeWebhook(
      new TextEncoder().encode(spoofedCheckoutPayload).buffer,
      signWebhook(spoofedCheckoutPayload, CONNECT_WEBHOOK_SECRET, nowSec),
    ).pipe(Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer))),
  );

  expect(spoofedStatus).toBe(200);

  // Bad signature returns 400, logs a safe warning (no secrets/raw sig), zero error logs, zero Sentry reports.
  const badSigStatus = await db.runPromise(
    receiveBountyStripeWebhook(
      new TextEncoder().encode(accountUpdatedPayload).buffer,
      "t=12345,v1=0000",
    ).pipe(Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer))),
  );

  expect(badSigStatus).toBe(400);
  expect(capturedLogs.filter((entry) => entry.level === "Error")).toHaveLength(0);
  const warnings = capturedLogs.filter((entry) => entry.level === "Warn");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.serialized).toContain("verify webhook timestamp");
  expect(warnings[0]?.serialized).not.toContain("v1=0000");
  assertNoSecrets(warnings[0]?.serialized ?? "", puller.cookie);
  expect(sentryEnvelopes).toHaveLength(0);

  // Valid signature whose Stripe lookup fails returns 500, logs structured error, and reports to Sentry.
  const buyer = await signUp(BUYER_EMAIL, "Rob Buyer");

  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const created = yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "create_bounty",
          partName: "Gauge Cluster",
          yearMin: 2012,
          yearMax: 2014,
          make: "Honda",
          model: "Civic",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 10_000,
          shippingCents: 2000,
        },
        stubGeo,
      );

      yield* mutateBounty(
        puller.id,
        "Sam P.",
        {
          action: "submit_offer",
          bountyId: created.id,
          offerCents: 10_000,
          shippingCents: 2000,
          yardName: "Wrench-A-Part Austin",
          etaDays: 2,
        },
        stubGeo,
      );

      const [offer] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(
        yield* sql`SELECT id::text AS id FROM bounties.offer WHERE bounty_id = ${created.id}::uuid`,
      );

      if (!offer) throw new Error("Expected offer row");

      yield* mutateBounty(
        buyer.id,
        "Rob B.",
        {
          action: "accept_offer",
          bountyId: created.id,
          offerId: offer.id,
          seenOffer: {
            offerCents: 10_000,
            shippingCents: 2000,
            deliveryMethod: "ship",
            etaDays: 2,
          },
        },
        stubGeo,
      );
      yield* prepareEscrowCheckout(buyer.id, created.id);
      yield* markEscrowFunded(created.id, "pi_webhook_fail_1");
    }),
  );

  stripeHandler = () =>
    Response.json(
      {
        error: {
          type: "api_error",
          code: "stripe_backend_unavailable",
          message: "Temporary Stripe outage",
        },
      },
      { status: 500 },
    );

  const refundPayload = JSON.stringify({
    type: "charge.refunded",
    livemode: false,
    data: { object: { payment_intent: "pi_webhook_fail_1", refunded: true } },
  });

  const internalFailStatus = await db.runPromise(
    receiveBountyStripeWebhook(
      new TextEncoder().encode(refundPayload).buffer,
      signWebhook(refundPayload, WEBHOOK_SECRET, nowSec),
    ).pipe(Effect.provide(Layer.mergeAll(configLayer, testLoggerLayer))),
  );

  expect(internalFailStatus).toBe(500);

  const errorLogs = capturedLogs.filter((entry) => entry.level === "Error");
  expect(errorLogs).toHaveLength(1);
  const logLine = errorLogs[0]?.serialized ?? "";
  expect(logLine).toContain("account.bountyStripeWebhook");
  expect(logLine).toContain("BountyStripeError");
  expect(logLine).toContain('"stripeStatus":500');
  expect(logLine).toContain('"stripeType":"api_error"');
  expect(logLine).toContain('"stripeCode":"stripe_backend_unavailable"');
  assertNoSecrets(logLine, buyer.cookie);

  expect(sentryEnvelopes).toHaveLength(1);
  const envelope = sentryEnvelopes[0] ?? "";
  expect(envelope).toContain("account.bountyStripeWebhook");
  expect(envelope).toContain("BountyStripeError");
  expect(envelope).toContain('"stripe_status":"500"');
  expect(envelope).toContain('"stripe_type":"api_error"');
  assertNoSecrets(envelope, buyer.cookie);
});
