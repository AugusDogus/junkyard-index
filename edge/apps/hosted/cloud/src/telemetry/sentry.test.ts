import { expect, spyOn, test } from "bun:test";
import { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect, Logger, Result } from "effect";
import { telemetryBindings } from "../../alchemy.telemetry.ts";
import { SqlError, StatementTimeoutError, UnknownError } from "effect/sql/SqlError";
import { BountyStripeError } from "../bounties/stripe-connect.ts";
import { reportDashboardResponse, reportFailure, YardsStuck } from "./sentry.ts";

test("parallel replays emit zero bindings even with production configuration present", async () => {
  const bindings = await Effect.runPromise(
    telemetryBindings.pipe(
      Effect.provideService(Stage, "parallel"),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            JUNKYARD_TELEMETRY_ENABLED: "true",
            JUNKYARD_PRODUCTION_SENTRY_DSN: "must-not-be-read",
          }),
        ),
      ),
    ),
  );

  expect(bindings).toEqual({});
});

test("a Worker failure reaches the loopback Sentry envelope without request or exception content", async () => {
  const envelopes: string[] = [];

  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe("/api/1/envelope/");
      envelopes.push(await request.text());

      return Response.json({});
    },
  });

  const outbound = spyOn(globalThis, "fetch");

  try {
    const binding = await Effect.runPromise(
      telemetryBindings.pipe(
        Effect.provideService(Stage, "verification"),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_TELEMETRY_ENABLED: "true",
              JUNKYARD_TELEMETRY_RELEASE: "fixture",
              JUNKYARD_TELEMETRY_LOCAL_PORT: String(sink.port),
            }),
          ),
        ),
      ),
    );

    const environment = ConfigProvider.layer(ConfigProvider.fromUnknown(binding));
    const privateError = new Error("raw-query cookie=session-marker");

    const out = await Effect.runPromise(
      Effect.fail(privateError).pipe(
        Effect.tapCause(reportFailure("api.search")),
        Effect.result,
        Effect.provide(environment),
      ),
    );

    expect(Result.isFailure(out) && out.failure === privateError).toBe(true);
    await Effect.runPromise(
      Effect.succeed(400).pipe(
        Effect.tapCause(reportFailure("api.read")),
        Effect.provide(environment),
      ),
    );
    await Effect.runPromise(
      reportDashboardResponse(new Response("private response body", { status: 500 })).pipe(
        Effect.provide(environment),
      ),
    );
    await Effect.runPromise(
      reportDashboardResponse(new Response(null, { status: 404 })).pipe(
        Effect.provide(environment),
      ),
    );
    expect(envelopes).toHaveLength(2);
    expect(envelopes[1]).toContain("DashboardRenderFailed");
    expect(envelopes[1]).not.toContain("private response body");
    expect(envelopes[0]).toContain("api.search");
    expect(envelopes[0]).toContain("WorkerFailure");
    expect(envelopes[0]).toContain('"environment":"verification"');
    expect(envelopes[0]).not.toContain("session-marker");
    expect(envelopes[0]).not.toContain("raw-query");

    for (const reason of [
      new StatementTimeoutError({
        message: "raw-query",
        cause: Object.assign(new Error("session-marker"), { code: "57014" }),
      }),
      new UnknownError({ cause: { code: "raw-query session-marker" } }),
    ])
      await Effect.runPromise(
        Effect.fail(new SqlError({ reason })).pipe(
          Effect.tapCause(reportFailure("api.read")),
          Effect.result,
          Effect.provide(environment),
        ),
      );

    expect(envelopes[2]).toContain('"sql_reason":"StatementTimeoutError"');
    expect(envelopes[2]).toContain('"sql_code":"57014"');
    expect(envelopes[3]).toContain('"sql_reason":"UnknownError"');
    expect(envelopes[3]).not.toContain("sql_code");

    for (const envelope of envelopes.slice(2)) {
      expect(envelope).not.toContain("raw-query");
      expect(envelope).not.toContain("session-marker");
    }

    for (const paths of [["/junkyards/texas/a-yard"], ["/junkyards/texas/a-yard?session-marker"]])
      await Effect.runPromise(
        Effect.fail(new YardsStuck({ paths })).pipe(
          Effect.tapCause(reportFailure("snapshots.sync")),
          Effect.result,
          Effect.provide(environment),
        ),
      );

    expect(envelopes[4]).toContain('"yards":["/junkyards/texas/a-yard"]');
    expect(envelopes[5]).not.toContain("a-yard");

    await Effect.runPromise(
      Effect.fail(
        new BountyStripeError({
          operation: "accounts",
          status: 403,
          type: "invalid_request_error",
          code: "account_invalid",
          detail: "HTTP 403: secret-email@example.com cookie=session-marker",
        }),
      ).pipe(
        Effect.tapCause(reportFailure("account.startPullerConnectOnboarding")),
        Effect.result,
        Effect.provide(environment),
      ),
    );

    expect(envelopes[6]).toContain("BountyStripeError");
    expect(envelopes[6]).toContain('"stripe_status":"403"');
    expect(envelopes[6]).toContain('"stripe_type":"invalid_request_error"');
    expect(envelopes[6]).toContain('"stripe_code":"account_invalid"');
    expect(envelopes[6]).not.toContain("secret-email");
    expect(envelopes[6]).not.toContain("session-marker");

    // workerd supports manual and follow. Only manual keeps exports on the configured collector.
    expect(outbound.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
  } finally {
    outbound.mockRestore();
    await sink.stop(true);
  }
});

test("reportFailure logs an export warning when the Sentry transport fails instead of silently succeeding", async () => {
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("upstream down", { status: 503 });
    },
  });

  const warnings: unknown[] = [];

  const watch = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (String(logLevel) === "Warn") warnings.push(message);
    }),
  ]);

  try {
    const binding = await Effect.runPromise(
      telemetryBindings.pipe(
        Effect.provideService(Stage, "verification"),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              JUNKYARD_TELEMETRY_ENABLED: "true",
              JUNKYARD_TELEMETRY_RELEASE: "fixture",
              JUNKYARD_TELEMETRY_LOCAL_PORT: String(sink.port),
            }),
          ),
        ),
      ),
    );

    const environment = ConfigProvider.layer(ConfigProvider.fromUnknown(binding));

    await Effect.runPromise(
      reportDashboardResponse(new Response("boom", { status: 500 })).pipe(
        Effect.provide(environment),
        Effect.provide(watch),
      ),
    );

    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings[0])).toContain("Worker error export failed");
  } finally {
    await sink.stop(true);
  }
});
