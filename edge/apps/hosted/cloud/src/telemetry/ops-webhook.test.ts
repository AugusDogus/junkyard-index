import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect, Schema } from "effect";
import { telemetryBindings } from "../../alchemy.telemetry.ts";
import { emitOpsWebhook, OPS_WEBHOOK_SIGNATURE_HEADER, sendOpsWebhook } from "./ops-webhook.ts";

const WorkerErrorEnvelope = Schema.Struct({
  id: Schema.NonEmptyString,
  event: Schema.Literal("worker.error"),
  key: Schema.String,
  data: Schema.Struct({
    operation: Schema.String,
    kind: Schema.String,
    release: Schema.String,
  }),
});

test("emitOpsWebhook signs payload with HMAC-SHA256 and uses manual redirect", async () => {
  const deliveries: Array<{
    readonly url: string;
    readonly signature: string | null;
    readonly redirect: RequestRedirect | undefined;
    readonly body: string;
  }> = [];

  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);

      deliveries.push({
        url: String(input),
        signature: headers.get(OPS_WEBHOOK_SIGNATURE_HEADER),
        redirect: init?.redirect,
        body: Schema.is(Schema.String)(init?.body) ? init.body : "",
      });

      return new Response("ok", { status: 202 });
    },
    { preconnect: fetch.preconnect },
  );

  const secret = "test-webhook-secret-hex";
  const url = "https://relay.t3.codes/webhooks/test-token";

  await Effect.runPromise(
    emitOpsWebhook(
      {
        event: "worker.error",
        key: "api.search:SqlError",
        data: { operation: "api.search", kind: "SqlError", release: "sha-123" },
      },
      transport,
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            JUNKYARD_OPS_WEBHOOK_URL: url,
            JUNKYARD_OPS_WEBHOOK_SECRET: secret,
          }),
        ),
      ),
    ),
  );

  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]?.url).toBe(url);
  expect(deliveries[0]?.redirect).toBe("manual");
  expect(deliveries[0]?.signature).toBe(
    "sha256=" +
      createHmac("sha256", secret)
        .update(deliveries[0]?.body ?? "")
        .digest("hex"),
  );

  const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(WorkerErrorEnvelope))(
    deliveries[0]?.body ?? "{}",
  );

  expect(parsed.key).toBe("api.search:SqlError");
  expect(parsed.data).toEqual({
    operation: "api.search",
    kind: "SqlError",
    release: "sha-123",
  });
});

test("emitOpsWebhook is a no-op when unconfigured and fail-open on transport errors", async () => {
  let calls = 0;

  const transport: typeof fetch = Object.assign(
    async () => {
      calls += 1;
      throw new Error("network down");
    },
    { preconnect: fetch.preconnect },
  );

  const sampleYardEvent = {
    event: "form.yard_request" as const,
    key: "req-1",
    data: { requestId: "req-1", yardName: "Acme U-Pull", website: "https://acme.example" },
  };

  await Effect.runPromise(
    emitOpsWebhook(sampleYardEvent, transport).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
    ),
  );

  expect(calls).toBe(0);

  await Effect.runPromise(
    emitOpsWebhook(sampleYardEvent, transport).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            JUNKYARD_OPS_WEBHOOK_URL: "https://relay.t3.codes/webhooks/test",
            JUNKYARD_OPS_WEBHOOK_SECRET: "secret",
          }),
        ),
      ),
    ),
  );

  expect(calls).toBe(1);
});

test("sendOpsWebhook returns true only on 2xx and false on non-2xx, transport errors, or missing config", async () => {
  const sampleEvent = {
    event: "ingestion.systemic_outage" as const,
    key: "2026-12-28:abc123",
    data: {
      day: "2026-12-28",
      errorHash: "abc123",
      normalizedError: "container returned http 503: service not found: stage",
      count: 10,
      windowMinutes: 30,
      sampleSources: ["row52"],
    },
  };

  const configLayer = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      JUNKYARD_OPS_WEBHOOK_URL: "https://relay.t3.codes/webhooks/test",
      JUNKYARD_OPS_WEBHOOK_SECRET: "secret",
    }),
  );

  const okTransport: typeof fetch = Object.assign(
    async () => new Response("accepted", { status: 202 }),
    { preconnect: fetch.preconnect },
  );

  const err500Transport: typeof fetch = Object.assign(
    async () => new Response("server error", { status: 500 }),
    { preconnect: fetch.preconnect },
  );

  const throwTransport: typeof fetch = Object.assign(
    async () => {
      throw new Error("socket hang up");
    },
    { preconnect: fetch.preconnect },
  );

  expect(
    await Effect.runPromise(
      sendOpsWebhook(sampleEvent, okTransport).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      ),
    ),
  ).toBe(false);

  expect(
    await Effect.runPromise(
      sendOpsWebhook(sampleEvent, okTransport).pipe(Effect.provide(configLayer)),
    ),
  ).toBe(true);

  expect(
    await Effect.runPromise(
      sendOpsWebhook(sampleEvent, err500Transport).pipe(Effect.provide(configLayer)),
    ),
  ).toBe(false);

  expect(
    await Effect.runPromise(
      sendOpsWebhook(sampleEvent, throwTransport).pipe(Effect.provide(configLayer)),
    ),
  ).toBe(false);
});

test("telemetryBindings only attaches ops webhook bindings in production stage", async () => {
  const baseEnv = {
    JUNKYARD_TELEMETRY_ENABLED: "true",
    JUNKYARD_TELEMETRY_RELEASE: "release-1",
    JUNKYARD_PRODUCTION_SENTRY_DSN:
      "https://0123456789abcdef0123456789abcdef@o12345.ingest.us.sentry.io/999",
    JUNKYARD_OPS_WEBHOOK_URL: "https://relay.t3.codes/webhooks/prod",
    JUNKYARD_OPS_WEBHOOK_SECRET: "prod-secret",
  };

  const prodBindings = await Effect.runPromise(
    telemetryBindings.pipe(
      Effect.provideService(Stage, "production"),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(baseEnv))),
    ),
  );

  expect(prodBindings.JUNKYARD_OPS_WEBHOOK_URL).toBe("https://relay.t3.codes/webhooks/prod");
  expect(prodBindings.JUNKYARD_OPS_WEBHOOK_SECRET).toBe("prod-secret");

  const previewBindings = await Effect.runPromise(
    telemetryBindings.pipe(
      Effect.provideService(Stage, "pr-967"),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(baseEnv))),
    ),
  );

  expect(previewBindings).toEqual({});
});
