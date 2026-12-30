import { expect, spyOn, test } from "bun:test";
import { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect } from "effect";
import { HttpServerRequest } from "effect/http";
import { buyerTelemetry } from "../../alchemy.telemetry.ts";
import { buyerTelemetryResponse } from "./posthog.ts";

test("buyer telemetry accepts only reviewed, same-origin fields and honors browser privacy signals", async () => {
  const posts: string[] = [];
  let redirectCollector = false;

  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      expect(new URL(r.url).pathname).toBe("/batch/");
      expect(r.headers.get("cookie")).toBeNull();
      expect(r.headers.get("authorization")).toBeNull();
      posts.push(await r.text());

      return redirectCollector
        ? new Response(null, { status: 307, headers: { location: "/redirected" } })
        : Response.json({});
    },
  });

  const outbound = spyOn(globalThis, "fetch");

  try {
    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        JUNKYARD_TELEMETRY_ENABLED: "true",
        JUNKYARD_TELEMETRY_RELEASE: "fixture",
        JUNKYARD_TELEMETRY_LOCAL_PORT: String(sink.port),
      }),
    );

    const binding = (stage: string) =>
      Effect.runPromise(
        buyerTelemetry.pipe(Effect.provideService(Stage, stage), Effect.provide(config)),
      );

    expect(await binding("parallel")).toBeUndefined();
    const settings = await binding("verification");

    const run = (payload: string, headers: Record<string, string> = {}) =>
      Effect.runPromise(
        buyerTelemetryResponse.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://fixture.localhost/api/buyer-telemetry", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  origin: "https://fixture.localhost",
                  ...headers,
                },
                body: payload,
              }),
            ),
          ),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ JUNKYARD_BUYER_POSTHOG: JSON.stringify(settings) }),
            ),
          ),
        ),
      );

    const documentId = crypto.randomUUID();
    const properties = { query_length: 5, result_count: 4 };
    const data = JSON.stringify({ documentId, event: "search_completed", properties });
    expect((await run(data, { cookie: "private-marker" })).status).toBe(204);
    expect(
      (
        await run(
          JSON.stringify({
            documentId,
            event: "search_completed",
            properties: { ...properties, query: "private-marker" },
          }),
        )
      ).status,
    ).toBe(400);
    expect((await run(data, { origin: "https://elsewhere.invalid" })).status).toBe(403);
    expect((await run(data, { authorization: "Bearer oracle-marker" })).status).toBe(204);
    expect((await run(data, { dnt: "1" })).status).toBe(204);
    expect((await run(data, { "sec-gpc": "1" })).status).toBe(204);
    expect(
      (await run(data, { "user-agent": "Mozilla/5.0 HeadlessChrome/130.0.0.0 Safari/537.36" }))
        .status,
    ).toBe(204);
    expect((await run(" ".repeat(2048) + data)).status).toBe(400);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('"event":"search_completed"');
    expect(posts[0]).toContain('"result_count":4');
    expect(posts[0]).toContain('"$process_person_profile":false');
    expect(posts[0]).not.toContain("private-marker");

    expect(
      (
        await run(
          JSON.stringify({
            documentId,
            event: "saved_search_created",
            properties: {
              tier: "full",
              has_query: true,
              has_filters: false,
              email_alerts_enabled: true,
              discord_alerts_enabled: false,
            },
          }),
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await run(
          JSON.stringify({
            documentId,
            event: "saved_search_created",
            properties: {
              tier: "full",
              has_query: true,
              has_filters: false,
              email_alerts_enabled: true,
              discord_alerts_enabled: false,
              query: "1GKS2EEF8BR388272",
            },
          }),
        )
      ).status,
    ).toBe(400);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain('"event":"saved_search_created"');

    expect(
      (
        await run(
          JSON.stringify({
            documentId,
            event: "alert_cta_clicked",
            properties: {
              surface: "search_zero",
              cta_action: "start_trial",
            },
          }),
        )
      ).status,
    ).toBe(204);
    expect(posts).toHaveLength(3);
    expect(posts[2]).toContain('"event":"alert_cta_clicked"');
    expect(posts[2]).toContain('"surface":"search_zero"');
    expect(posts[2]).not.toContain("experiment_id");

    redirectCollector = true;
    expect((await run(data)).status).toBe(502);
    expect(posts).toHaveLength(4);

    // workerd supports manual and follow. Only manual keeps exports on the configured collector.
    expect(outbound.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
  } finally {
    outbound.mockRestore();
    await sink.stop(true);
  }
});

test("failed delivery details reach Sentry once in ten minutes, with nothing but the failure name", async () => {
  const sent: { readonly host: string; readonly body: string }[] = [];

  const outbound = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        sent.push({ host: url.host, body: await new Response(init?.body ?? null).text() });

        return Response.json({});
      },
      { preconnect: () => undefined },
    ),
  );

  const config = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      JUNKYARD_BUYER_POSTHOG: JSON.stringify({
        environment: "verification",
        host: "http://127.0.0.1:9",
        token: "phc_testlocal",
        release: "fixture",
      }),
      JUNKYARD_WORKER_SENTRY: JSON.stringify({
        dsn: "http://synthetic@127.0.0.1:8/1",
        environment: "verification",
        release: "fixture",
      }),
    }),
  );

  try {
    for (let i = 0; i < 2; i += 1) {
      const response = await Effect.runPromise(
        buyerTelemetryResponse.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://fixture.localhost/api/buyer-telemetry", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  origin: "https://fixture.localhost",
                },
                body: JSON.stringify({
                  documentId: "550e8400-e29b-41d4-a716-446655440000",
                  event: "bounty_details_failed",
                  properties: { status: 404 },
                }),
              }),
            ),
          ),
          Effect.provide(config),
        ),
      );

      expect(response.status).toBe(204);
    }
  } finally {
    outbound.mockRestore();
  }

  const reports = sent.filter(({ host }) => host.endsWith(":8"));
  expect(reports).toHaveLength(1);
  expect(reports[0]?.body).toContain("BountyDetailsFailed");
  expect(reports[0]?.body).not.toContain("550e8400");
});
