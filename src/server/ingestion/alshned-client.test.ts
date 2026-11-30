import { afterEach, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, TestClock, TestContext } from "effect";
import {
  bristolRequestOrigin,
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { fetchAlshnedPage } from "./alshned-client";
import { streamAlshnedInventory } from "./alshned-connector";
import type { ProviderRequestGate } from "./provider-http-client";
import { ALSHNED_CATALOG, ALSHNED_ORIGIN } from "./alshned-parser";

const originalFetch = globalThis.fetch;
const direct: ProviderRequestGate = (request) => request;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function stub(run: (options?: RequestInit) => Promise<Response>) {
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, options?: RequestInit) => run(options),
    { preconnect: originalFetch.preconnect },
  );
}

test("attributes Alshned catalog dispatches to the Bristol yard", async () => {
  const yards: (string | undefined)[] = [];
  stub(async () => {
    yards.push(crawlYardForOrigin(new URL(ALSHNED_CATALOG).origin));
    return new Response("<html><body>Catalog</body></html>", {
      headers: { "content-type": "text/html" },
    });
  });
  await crawlTraffic.run(new CrawlTraffic(), () =>
    Effect.runPromise(fetchAlshnedPage(ALSHNED_CATALOG, direct)),
  );
  expect(yards).toEqual(["bristol"]);
});

test("Alshned checks shared admission before fetching a catalog page", async () => {
  const originalOrigin = process.env.CRAWL_BUDGET_ORIGIN;
  const originalKey = process.env.CRAWL_BUDGET_VERCEL_KEY;
  const origin =
    "https://junkyard-index-rewrite-crawlbu-test.augusdogus.workers.dev";
  const calls: string[] = [];
  try {
    process.env.CRAWL_BUDGET_ORIGIN = origin;
    delete process.env.CRAWL_BUDGET_VERCEL_KEY;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, options?: RequestInit) => {
        calls.push(String(input));
        expect(options?.method).toBe("POST");
        expect(JSON.parse(String(options?.body))).toMatchObject({
          source: "alshned",
          destination: {
            kind: "inventory",
            localYard: "bristol",
            url: ALSHNED_CATALOG,
          },
        });
        return Response.json({ decision: "defer" });
      },
      { preconnect: originalFetch.preconnect },
    );
    const read = () =>
      Effect.runPromise(
        Effect.either(fetchAlshnedPage(ALSHNED_CATALOG, direct)),
      );
    expect(await read()).toMatchObject({
      _tag: "Left",
      left: { message: expect.stringContaining("configuration is incomplete") },
    });
    expect(calls).toEqual([]);
    process.env.CRAWL_BUDGET_VERCEL_KEY = "a".repeat(64);
    expect(await read()).toMatchObject({
      _tag: "Left",
      left: { message: expect.stringContaining("deferred alshned/bristol") },
    });
    expect(calls).toEqual([origin + "/v1/vercel/admit"]);
  } finally {
    if (originalOrigin === undefined) delete process.env.CRAWL_BUDGET_ORIGIN;
    else process.env.CRAWL_BUDGET_ORIGIN = originalOrigin;
    if (originalKey === undefined) delete process.env.CRAWL_BUDGET_VERCEL_KEY;
    else process.env.CRAWL_BUDGET_VERCEL_KEY = originalKey;
  }
});

test("Alshned stalled body deadline aborts its request and settles reader cleanup", async () => {
  let canceled = false;
  let signal: AbortSignal | null | undefined;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    }),
    { headers: { "content-type": "text/html" } },
  );
  stub(async (options) => {
    signal = options?.signal;
    return response;
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        fetchAlshnedPage(ALSHNED_CATALOG, direct),
      );
      yield* TestClock.adjust("25 seconds");
      return yield* Effect.either(Fiber.join(fiber));
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  expect(canceled).toBe(true);
  expect(signal?.aborted).toBe(true);
  expect(response.body?.locked).toBe(false);
});

test("Alshned denied response cancels its unread body exactly once without retry", async () => {
  let calls = 0;
  let cancellations = 0;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        cancellations++;
      },
    }),
    { status: 403, headers: { "content-type": "text/html" } },
  );
  stub(async () => {
    calls++;
    return response;
  });
  const result = await Effect.runPromise(
    Effect.either(fetchAlshnedPage(ALSHNED_CATALOG, direct)),
  );
  expect(result).toMatchObject({
    _tag: "Left",
    left: { message: expect.stringContaining("403") },
  });
  expect(calls).toBe(1);
  expect(cancellations).toBe(1);
  expect(response.body?.locked).toBe(false);
});

test("Alshned interruption waits for pending fetch settlement before completing", async () => {
  let aborted = false;
  let settled = false;
  let signal: AbortSignal | null | undefined;
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const abortStarted = yield* Deferred.make<void>();
      const settle = yield* Deferred.make<void>();
      stub((options) => {
        signal = options?.signal;
        Effect.runSync(Deferred.succeed(started, undefined));
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            Effect.runSync(Deferred.succeed(abortStarted, undefined));
          });
          void Effect.runPromise(Deferred.await(settle)).then(() => {
            settled = true;
            reject(new Error("mock transport settled after cancellation"));
          });
        });
      });
      const request = yield* Effect.fork(
        fetchAlshnedPage(ALSHNED_CATALOG, direct),
      );
      yield* Deferred.await(started);
      const interruption = yield* Effect.fork(Fiber.interrupt(request));
      yield* Deferred.await(abortStarted);
      expect(aborted).toBe(true);
      expect(settled).toBe(false);
      expect(yield* Fiber.poll(interruption)).toMatchObject({ _tag: "None" });
      yield* Deferred.succeed(settle, undefined);
      yield* Fiber.join(interruption);
      expect(settled).toBe(true);
      expect(signal?.aborted).toBe(true);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
});

test("Alshned overlapping default invocations hold the shared gate through failed body cleanup and a 2.5-second completed gap", async () => {
  let calls = 0;
  let cancellationStarted = false;
  let cancellationSettled = false;
  const options = {
    maxPages: 1,
    onBatch: () => Effect.void,
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const settle = yield* Deferred.make<void>();
      const cleaned = yield* Deferred.make<void>();
      const response = new Response(
        new ReadableStream<Uint8Array>({
          async cancel() {
            cancellationStarted = true;
            await Effect.runPromise(Deferred.await(settle));
            cancellationSettled = true;
            Effect.runSync(Deferred.succeed(cleaned, undefined));
          },
        }),
        { status: 403, headers: { "content-type": "text/html" } },
      );
      stub(async () => {
        calls++;
        Effect.runSync(Deferred.succeed(started, undefined));
        return calls === 1
          ? response
          : new Response("unavailable", {
              status: 503,
              headers: { "content-type": "text/html" },
            });
      });
      const first = yield* Effect.fork(
        streamAlshnedInventory(options).pipe(Effect.either),
      );
      yield* Deferred.await(started);
      const second = yield* Effect.fork(
        streamAlshnedInventory(options).pipe(Effect.either),
      );
      yield* TestClock.adjust("3 seconds");
      expect(cancellationStarted).toBe(true);
      expect(cancellationSettled).toBe(false);
      expect(calls).toBe(1);
      yield* Deferred.succeed(settle, undefined);
      yield* Deferred.await(cleaned);
      yield* TestClock.adjust("2499 millis");
      expect(calls).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(calls).toBe(2);
      yield* TestClock.adjust("2500 millis");
      expect((yield* Fiber.join(first))._tag).toBe("Left");
      expect((yield* Fiber.join(second))._tag).toBe("Left");
      expect(response.body?.locked).toBe(false);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
});

test("scopes the native Bristol GET to its reviewed origin", async () => {
  let observed: string | undefined;
  stub(async () => {
    observed = bristolRequestOrigin.getStore();
    return new Response("body", { headers: { "content-type": "text/html" } });
  });
  expect(
    await Effect.runPromise(fetchAlshnedPage(ALSHNED_CATALOG, direct)),
  ).toBe("body");
  expect(observed).toBe(ALSHNED_ORIGIN);
  expect(bristolRequestOrigin.getStore()).toBeUndefined();
});
