import { afterEach, expect, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { observeCrawlHttp } from "./crawl-http-observer";
import { crawlTraffic, CrawlTraffic } from "./crawl-traffic";
import { Clock, Effect, Fiber, TestClock, TestContext } from "effect";
import {
  CHASENCARS_MAX_BODY_BYTES,
  chasencarsRequestGate,
  readChasencarsPage,
} from "./chasencars-client";
import type { ProviderRequestGate } from "./provider-http-client";

const originalFetch = globalThis.fetch;
const direct: ProviderRequestGate = (request) => request;
const url = "https://chasencarsauto.com/inventory/";
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function stub(run: (url: string, options?: RequestInit) => Promise<Response>) {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, options?: RequestInit) =>
      run(input instanceof Request ? input.url : String(input), options),
    { preconnect: originalFetch.preconnect },
  );
}
test("Chase N Cars performs one bounded manual GET and consumes its full native body", async () => {
  const calls: RequestInit[] = [];
  stub(async (_url, options) => {
    if (options) calls.push(options);
    return new Response("<html>native body</html>", {
      headers: { "content-type": "text/html" },
    });
  });
  expect(await Effect.runPromise(readChasencarsPage(url, direct))).toBe(
    "<html>native body</html>",
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.redirect).toBe("manual");
  expect(calls[0]?.signal?.aborted).toBe(true);
});
test("the ordinary Tulsa reader reports its own wire sends and optional completion times", async () => {
  observeCrawlHttp();
  const previous = process.env.TULSA_CRAWL_TIMING;
  const traffic = new CrawlTraffic();
  const origin = new URL(url).origin;
  stub(async () => {
    const own = { origin };
    const foreign = { origin: "https://example.org" };
    for (const request of [own, foreign]) {
      channel("undici:request:create").publish({ request });
      channel("undici:client:sendHeaders").publish({ request });
      channel("undici:request:headers").publish({
        request,
        response: { statusCode: 200, headers: [] },
      });
      channel("undici:request:trailers").publish({ request });
    }
    return new Response("native", { headers: { "content-type": "text/html" } });
  });
  try {
    for (const timing of ["false", "true"]) {
      process.env.TULSA_CRAWL_TIMING = timing;
      await crawlTraffic.run(traffic, () =>
        Effect.runPromise(readChasencarsPage(url, direct)),
      );
    }
    const own = traffic
      .rows()
      .filter((row) => row.host === "chasencarsauto.com");
    expect(own).toHaveLength(2);
    expect(own.every((row) => row.yard === "tulsa" && row.count === 1)).toBe(
      true,
    );
    const timed = own.filter((row) => "timing" in row);
    expect(timed).toHaveLength(1);
    expect(timed[0]?.timing).toEqual([expect.any(Number), expect.any(Number)]);
    const foreign = traffic.rows().filter((row) => row.host === "example.org");
    expect(foreign).toHaveLength(1);
    expect(foreign[0]).toMatchObject({ count: 2 });
    expect(foreign[0]).not.toHaveProperty("yard");
    expect(foreign[0]).not.toHaveProperty("timing");
  } finally {
    if (previous === undefined) delete process.env.TULSA_CRAWL_TIMING;
    else process.env.TULSA_CRAWL_TIMING = previous;
  }
});
test("Chase N Cars refuses foreign/detail destinations, denied/challenge/status boundaries, partial bytes and unknown outcomes without retry", async () => {
  let calls = 0;
  stub(async () => {
    calls++;
    return new Response("unused");
  });
  for (const target of [
    "https://foreign.test/used-parts/ACURA",
    url + "?page=2",
    url + "/MDX/AD4656/2017",
    "https://chasencarsauto.com/wp-json/",
  ])
    expect(
      (
        await Effect.runPromise(
          Effect.either(readChasencarsPage(target, direct)),
        )
      )._tag,
    ).toBe("Left");
  expect(calls).toBe(0);
  for (const response of [
    new Response("redirect", {
      status: 301,
      headers: { location: "https://foreign.test/" },
    }),
    new Response("challenge", { status: 403 }),
    new Response("unavailable", { status: 503 }),
    new Response("partial", { status: 206 }),
    new Response("{}", { headers: { "content-type": "application/json" } }),
    new Response("partial", {
      headers: {
        "content-type": "text/html",
        "content-range": "bytes 0-6/100",
      },
    }),
    new Response("short", {
      headers: { "content-type": "text/html", "content-length": "100" },
    }),
    new Response("x".repeat(CHASENCARS_MAX_BODY_BYTES + 1), {
      headers: { "content-type": "text/html" },
    }),
  ]) {
    calls = 0;
    stub(async () => {
      calls++;
      return response;
    });
    expect(
      (await Effect.runPromise(Effect.either(readChasencarsPage(url, direct))))
        ._tag,
    ).toBe("Left");
    expect(calls).toBe(1);
    expect(response.body?.locked).toBe(false);
  }
  calls = 0;
  stub(async () => {
    calls++;
    throw new Error("original-call outcome unknown");
  });
  const unknown = await Effect.runPromise(
    Effect.either(readChasencarsPage(url, direct)),
  );
  expect(unknown).toMatchObject({
    _tag: "Left",
    left: { message: expect.stringContaining("original-call outcome unknown") },
  });
  expect(calls).toBe(1);
});
test("Chase N Cars combined body deadline aborts and releases a stalled stream", async () => {
  let canceled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    }),
    { headers: { "content-type": "text/html" } },
  );
  stub(async () => response);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(readChasencarsPage(url, direct));
      yield* TestClock.adjust("20 seconds");
      return yield* Effect.either(Fiber.join(fiber));
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  expect(canceled).toBe(true);
  expect(response.body?.locked).toBe(false);
});
test("Chase N Cars shared gate serializes chunks with 1600ms padding, including failures", async () => {
  const starts: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const request = chasencarsRequestGate(
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
          return yield* Effect.fail("failed");
        }),
      ).pipe(Effect.either);
      const first = yield* Effect.fork(request),
        second = yield* Effect.fork(request);
      yield* TestClock.adjust("3200 millis");
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(starts).toHaveLength(2);
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(1600);
});

test("Tulsa paired reads stay on the private worker through a poll and a corrupt response", async () => {
  const { createHash } = await import("node:crypto");
  const origin =
    "https://junkyard-index-rewrite-crawlbu-fixture.augusdogus.workers.dev";
  const day = "2026-12-03",
    runId = crypto.randomUUID();
  const config = {
    TULSA_CRAWL_MODE: "paired",
    CRAWL_BUDGET_ORIGIN: origin,
    CRAWL_BUDGET_VERCEL_KEY: "a".repeat(64),
  };
  const previous = Object.fromEntries(
    Object.keys(config).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, config);
  const bound = {
    transport: { day, runId, mode: "paired" as const },
    ordinal: 2,
  };
  const calls: string[] = [];
  let corrupt = false;
  try {
    stub(async (target, req) => {
      calls.push(target);
      expect(target).toBe(origin + "/v1/vercel/tulsa/document");
      expect(req?.method).toBe("POST");
      expect(JSON.parse(String(req?.body))).toEqual({
        runId,
        demand: { day, ordinal: 2, url },
      });
      if (calls.length === 1) return new Response(null, { status: 202 });
      return new Response("body", {
        headers: {
          "content-type": "text/html",
          "content-length": "4",
          "x-tulsa-day": day,
          "x-tulsa-run": runId,
          "x-tulsa-url": url,
          "x-tulsa-ordinal": "2",
          "x-tulsa-attempt": crypto.randomUUID(),
          "x-tulsa-sha256": createHash("sha256")
            .update(corrupt ? "other" : "body")
            .digest("hex"),
        },
      });
    });
    expect(
      await Effect.runPromise(readChasencarsPage(url, direct, bound)),
    ).toBe("body");
    corrupt = true;
    expect(
      (
        await Effect.runPromise(
          Effect.either(readChasencarsPage(url, direct, bound)),
        )
      )._tag,
    ).toBe("Left");
    expect(
      (
        await Effect.runPromise(
          Effect.either(
            readChasencarsPage(url, direct, { ...bound, ordinal: 1 }),
          ),
        )
      )._tag,
    ).toBe("Left");
    expect(
      (await Effect.runPromise(Effect.either(readChasencarsPage(url, direct))))
        ._tag,
    ).toBe("Left");
    expect(calls).toHaveLength(3);
    process.env.TULSA_CRAWL_MODE = "fallback";
    for (const decision of ["deferred", "unknown"]) {
      stub(async (target, req) => {
        calls.push(target);
        expect(target).toBe(origin + "/v1/vercel/tulsa/fallback-admit");
        expect(JSON.parse(String(req?.body))).toMatchObject({
          day,
          runId,
          attempt: {
            source: "chasencars",
            native: { runId },
            destination: {
              kind: "group",
              method: "GET",
              localYards: ["tulsa"],
              url,
            },
          },
        });
        return decision === "deferred"
          ? Response.json({ decision: "defer" })
          : new Response(null, { status: 503 });
      });
      const result = await Effect.runPromise(
        Effect.either(
          readChasencarsPage(url, direct, {
            ordinal: 2,
            transport: { day, runId, mode: "fallback" },
          }),
        ),
      );
      expect(result).toMatchObject({
        _tag: "Left",
        left: { name: "CrawlAdmissionError", reason: decision },
      });
    }
    expect(calls).toHaveLength(5);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
