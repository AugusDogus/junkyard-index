import { expect, test } from "bun:test";
import { Effect } from "effect";
import { AVIATION_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/aviation-client";
import { DENTON_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/denton-client";
import { DentonError } from "../../src/server/ingestion/denton-html";
import { ProviderNotReadyDeferred } from "../../src/server/ingestion/provider-chunk-clock";
import { createIngestionContainerHandler } from "./server";

test("Denton mid-crawl /used-parts/... HTTP 403 deferral pauses with 10-minute cooldown and diagnostics instead of HTTP 500", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider: "Denton https://dentonauto.com/used-parts/MITSUBISHI/DIAMANTE/",
        detail:
          'HTTP 403 mid-crawl rate limit or temporary refusal (server=cloudflare, cf-ray=abc123-ATL, cf-mitigated=challenge, cache-provider=CLOUDWAYS-CACHE-DE, snippet="403 Forbidden"); backing off before resuming the last validated checkpoint.',
        cooldown: DENTON_MID_CRAWL_403_COOLDOWN,
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "denton",
        day: "2026-12-19",
        runId: "denton-403",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    errors: string[];
  };
  expect(body.source).toBe("denton");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(10 * 60_000);
  expect(body.errors).toHaveLength(1);
  expect(body.errors[0]).toContain("MITSUBISHI/DIAMANTE");
  expect(body.errors[0]).toContain("server=cloudflare");
  expect(body.errors[0]).toContain("cf-ray=abc123-ATL");
  expect(body.errors[0]).toContain("cf-mitigated=challenge");
});

test("Denton cold-start chunk-1 HTTP 403 DentonError returns HTTP 500 fail-closed with diagnostics", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () =>
      Effect.runPromise(
        Effect.fail(
          DentonError.create(
            "request/body https://dentonauto.com/about-us/",
            'Expected owned complete HTTP 200 HTML or exact native slash HTTP 301 at https://dentonauto.com/about-us/; received HTTP 403 (server=cloudflare, cf-ray=cold-403, snippet="403 Forbidden")',
          ),
        ),
      ),
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "denton",
        day: "2026-12-19",
        runId: "denton-cold-403",
      }),
    }),
  );
  expect(res.status).toBe(500);
  const body = (await res.json()) as { error: string };
  expect(body.error).toContain("received HTTP 403");
  expect(body.error).toContain("cf-ray=cold-403");
});

test("Aviation mid-crawl /used-parts/... HTTP 403 deferral pauses with 10-minute cooldown and diagnostics instead of HTTP 500", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider: "Aviation https://aviationauto.com/used-parts/ACURA/ILX",
        detail:
          'HTTP 403 mid-crawl rate limit or temporary refusal (server=nginx/1.28.3 (Ubuntu), wpo-cache-status=not cached, x-urg-storage=LOCAL-GP3, snippet="403 Forbidden"); backing off before resuming the last validated checkpoint.',
        cooldown: AVIATION_MID_CRAWL_403_COOLDOWN,
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "aviation",
        day: "2026-12-19",
        runId: "aviation-403",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    errors: string[];
  };
  expect(body.source).toBe("aviation");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(10 * 60_000);
  expect(body.errors).toHaveLength(1);
  expect(body.errors[0]).toContain("x-urg-storage=LOCAL-GP3");
  expect(body.errors[0]).toContain("403 Forbidden");
});
