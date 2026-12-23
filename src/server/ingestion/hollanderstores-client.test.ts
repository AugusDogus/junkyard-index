import { afterEach, expect, spyOn, test } from "bun:test";
import { Effect, Fiber, Option, TestClock, TestContext } from "effect";
import {
  HOLLANDERSTORES_CHUNK_CONCURRENCY,
  streamHollanderstoresInventory,
} from "./hollanderstores-connector";
import { DURABLE_SOURCE_DEFINITIONS } from "./durable-source";
import { streamHollanderstoresDurableInventory } from "./hollanderstores-durable";
import { HollanderstoresDurableCursor } from "./hollanderstores-durable-cursor";
import { hollanderstoresFixture } from "./hollanderstores-test-fixtures";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import {
  decodeHollanderstoresBatch,
  fetchHollanderstoresPage,
  HOLLANDERSTORES_VPIC_URL,
  HollanderstoresProviderError,
} from "./hollanderstores-client";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";
import {
  cachedHollanderstoresMakes,
  loadHollanderstoresMakes,
  type HollanderstoresMakeCache,
} from "./hollanderstores-make-cache";

let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
afterEach(() => fetchMock?.mockRestore());
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
const vin = "1HGCM82633A004352";

test("posts exactly the native card form and accepts a complete response", async () => {
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe(
          "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
        );
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("manual");
        expect(String(init?.body)).toBe("hdnChangeDisplay=card");
        return new Response("<html></html>", {
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const yard = HOLLANDERSTORES_YARDS[0];
  expect(await Effect.runPromise(fetchHollanderstoresPage(yard, gate))).toBe(
    "<html></html>",
  );
});
test("vPIC is mocked, identity joined and bounded to 50 unique valid VINs", async () => {
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe(HOLLANDERSTORES_VPIC_URL);
        expect(String(init?.body)).toBe(`format=json&data=${vin}`);
        return Response.json({
          Count: 1,
          Results: [{ VIN: vin, Make: "HONDA", ErrorCode: "0" }],
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  expect(
    await Effect.runPromise(decodeHollanderstoresBatch([vin], gate)),
  ).toEqual({ [vin]: "HONDA" });
  for (const values of [
    [],
    [vin, vin],
    Array.from({ length: 51 }, () => vin),
    ["INVALID"],
  ])
    expect(
      (await Effect.runPromiseExit(decodeHollanderstoresBatch(values, gate)))
        ._tag,
    ).toBe("Failure");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
test("foreign VINs fail and empty make decodes remain explicit rejects", async () => {
  fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      Count: 1,
      Results: [{ VIN: "5J8TB4H35DL015046", Make: "ACURA", ErrorCode: "0" }],
    }),
  );
  expect(
    (await Effect.runPromiseExit(decodeHollanderstoresBatch([vin], gate)))._tag,
  ).toBe("Failure");
  fetchMock.mockResolvedValue(
    Response.json({
      Count: 1,
      Results: [{ VIN: vin, Make: "", ErrorCode: "7" }],
    }),
  );
  expect(
    await Effect.runPromise(decodeHollanderstoresBatch([vin], gate)),
  ).toEqual({ [vin]: null });
});
test("successful VIN makes survive separate runs, nulls are never cached, native conflicts need no decode", async () => {
  const stored = new Map<string, string>();
  let decodes = 0,
    writes = 0;
  const cache: HollanderstoresMakeCache = {
    read: (vins) => Effect.succeed(vins.map((vin) => stored.get(vin) ?? null)),
    write: (makes) =>
      Effect.sync(() => {
        writes++;
        for (const [vin, make] of Object.entries(makes)) stored.set(vin, make);
      }),
  };
  const decode = (vins: readonly string[]) =>
    Effect.sync(() => {
      decodes++;
      return Object.fromEntries(vins.map((vin) => [vin, "HONDA"]));
    });
  expect(
    await Effect.runPromise(loadHollanderstoresMakes([vin], cache, decode)),
  ).toEqual({ [vin]: "HONDA" });
  expect(
    await Effect.runPromise(loadHollanderstoresMakes([vin], cache, decode)),
  ).toEqual({ [vin]: "HONDA" });
  expect(
    await Effect.runPromise(cachedHollanderstoresMakes([vin], cache)),
  ).toEqual({ [vin]: "HONDA" });
  expect(decodes).toBe(1);
  expect(writes).toBe(1);
  expect(
    await Effect.runPromise(
      loadHollanderstoresMakes(["5J8TB4H35DL015046"], cache, decode),
    ),
  ).toEqual({ "5J8TB4H35DL015046": "ACURA" });
  expect(decodes).toBe(1);
  stored.clear();
  expect(
    await Effect.runPromise(
      loadHollanderstoresMakes([vin], cache, () =>
        Effect.succeed({ [vin]: null }),
      ),
    ),
  ).toEqual({ [vin]: null });
  expect(stored.size).toBe(0);
});
test("persistent cache outages preserve failure without sending a decode", async () => {
  let decoded = false;
  const cache: HollanderstoresMakeCache = {
    read: () =>
      Effect.fail(
        new HollanderstoresProviderError({
          operation: "cache",
          cause: "offline",
        }),
      ),
    write: () => Effect.void,
  };
  const result = await Effect.runPromiseExit(
    loadHollanderstoresMakes([vin], cache, () => {
      decoded = true;
      return Effect.succeed({ [vin]: "HONDA" });
    }),
  );
  expect(result._tag).toBe("Failure");
  expect(decoded).toBe(false);
});

test("temporary native Message redirect retries slowly and cancels its body", async () => {
  let calls = 0,
    canceled = 0;
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        calls++;
        return calls === 1
          ? new Response(
              new ReadableStream({
                cancel() {
                  canceled++;
                },
              }),
              {
                status: 302,
                headers: { location: "/Message", "content-type": "text/html" },
              },
            )
          : new Response("complete", {
              headers: { "content-type": "text/html" },
            });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const value = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        fetchHollanderstoresPage(HOLLANDERSTORES_YARDS[0], gate),
      );
      yield* TestClock.adjust("20 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(value).toBe("complete");
  expect(calls).toBe(2);
  expect(canceled).toBe(1);
});

test("a stalled response body times out, cancels and unlocks before retry", async () => {
  let calls = 0,
    canceled = 0;
  let signal: AbortSignal | null | undefined;
  const stalled = new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        canceled++;
      },
    }),
    { headers: { "content-type": "text/html" } },
  );
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        if (calls === 1) {
          signal = init?.signal;
          return stalled;
        }
        expect(canceled).toBe(1);
        expect(stalled.body?.locked).toBe(false);
        return new Response("complete", {
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        fetchHollanderstoresPage(HOLLANDERSTORES_YARDS[0], gate),
      );
      yield* TestClock.adjust("320 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result).toBe("complete");
  expect(signal?.aborted).toBe(true);
  expect(calls).toBe(2);
});

test("a stalled durable card POST is cancelled and defers its cursor before the chunk deadline", async () => {
  const signals: AbortSignal[] = [];
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (_url: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Expected an abortable POST");
        signals.push(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const chunk = streamHollanderstoresDurableInventory(
    {
      startCursor: HollanderstoresDurableCursor.initial(),
      loadState: () =>
        Promise.reject(new Error("Unexpected initial state load")),
      onBatch: () => Effect.die("Partial census must not publish"),
    },
    (options) =>
      streamHollanderstoresInventory({
        ...options,
        decodeBatch: () => Effect.die("Unexpected decode"),
      }),
  );
  const run = Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(chunk);
      yield* TestClock.adjust(PROVIDER_CHUNK_WALL_LIMIT);
      const atDeadline = yield* Fiber.poll(fiber);
      // Let a regressed retry chain finish its virtual-time finalizers.
      if (Option.isNone(atDeadline)) yield* TestClock.adjust("20 minutes");
      expect(Option.isSome(atDeadline)).toBe(true);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  const failure: unknown = await run.catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(failure)).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
});

test("the chunk deadline interrupts a stalled page reader", async () => {
  let interrupted = false;
  const chunk = streamHollanderstoresInventory({
    readPage: () =>
      Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      ),
    decodeBatch: () => Effect.die("Unexpected decode"),
    onBatch: () => Effect.die("Partial census must not publish"),
  });
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.flip(chunk));
      yield* TestClock.adjust(PROVIDER_CHUNK_WALL_LIMIT);
      expect(Option.isSome(yield* Fiber.poll(fiber))).toBe(true);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(error).toBeInstanceOf(HollanderstoresProviderError);
  expect(error.message).toContain("chunk deadline");
  expect(interrupted).toBe(true);
});

test("a late semaphore turn keeps the previous page and skips the next POST", async () => {
  fetchMock = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected dispatch after waiting for a permit"),
  );
  const chunk = streamHollanderstoresInventory({
    maxPages: 2,
    readPage: (yard, page) =>
      yard === HOLLANDERSTORES_YARDS[0]
        ? Effect.succeed(hollanderstoresFixture(yard.code))
        : fetchHollanderstoresPage(
            yard,
            (request) => Effect.zipRight(Effect.sleep("59 seconds"), request),
            page,
          ),
    decodeBatch: () => Effect.die("Unexpected decode"),
    onBatch: () => Effect.die("Partial census must not publish"),
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(chunk);
      yield* TestClock.adjust(PROVIDER_CHUNK_WALL_LIMIT);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(1);
  expect(result.cursor.pages.map((page) => page.yard)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("large HTML responses stream past 4 MiB while native list requests specify a page", async () => {
  const large = "x".repeat(5 * 1024 * 1024);
  const yard = {
    ...HOLLANDERSTORES_YARDS[0],
    code: "aaaparts",
    websiteUrl: "https://aaaparts.hollanderstores.com/",
  };
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe(
          yard.websiteUrl + "VehicleDealerSearch?page=2",
        );
        expect(String(init?.body)).toBe("hdnChangeDisplay=list");
        return new Response(large, {
          headers: {
            "content-type": "text/html",
            "content-length": String(large.length),
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  expect(await Effect.runPromise(fetchHollanderstoresPage(yard, gate, 2))).toBe(
    large,
  );
});

test("cachedHollanderstoresMakes batches 500 VINs per cache read", async () => {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  const transliterate = (c: string) =>
    c >= "0" && c <= "9"
      ? Number(c)
      : ({
          A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
          J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
          S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
        }[c] ?? 0);
  const makeVin = (n: number) => {
    const raw = `1HGCM82603A${String(n).padStart(6, "0")}`;
    let sum = 0;
    for (let i = 0; i < 17; i++) sum += transliterate(raw[i]!) * weights[i]!;
    const check = sum % 11 === 10 ? "X" : String(sum % 11);
    return `${raw.slice(0, 8)}${check}${raw.slice(9)}`;
  };
  const vins = Array.from({ length: 650 }, (_, i) => makeVin(i + 1));
  const batchSizes: number[] = [];
  const cache: HollanderstoresMakeCache = {
    read: (batch) => {
      batchSizes.push(batch.length);
      return Effect.succeed(batch.map(() => "HONDA"));
    },
    write: () => Effect.void,
  };
  const result = await Effect.runPromise(cachedHollanderstoresMakes(vins, cache));
  expect(Object.keys(result).length).toBe(650);
  expect(batchSizes.sort((a, b) => b - a)).toEqual([500, 150]);
});

test("Hollander Stores batches distinct non-paged yards concurrently and defers HTTP 429 with Retry-After", async () => {
  expect(DURABLE_SOURCE_DEFINITIONS.hollanderstores.maxPagesPerChunk).toBe(8);
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await Effect.runPromise(
    streamHollanderstoresInventory({
      maxPages: 4,
      readPage: (yard) =>
        Effect.promise(async () => {
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight--;
          return hollanderstoresFixture(yard.code);
        }),
      decodeBatch: () => Effect.die("Unexpected decode"),
      onBatch: () => Effect.die("Partial census must not publish"),
    }),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(4);
  expect(maxInFlight).toBe(HOLLANDERSTORES_CHUNK_CONCURRENCY);

  fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("Too Many Requests", {
      status: 429,
      headers: { "Retry-After": "120", "content-type": "text/html" },
    }),
  );
  const rateLimited = await Effect.runPromise(
    Effect.either(fetchHollanderstoresPage(HOLLANDERSTORES_YARDS[0], gate)),
  );
  expect(rateLimited._tag).toBe("Left");
  if (rateLimited._tag === "Left") {
    expect(rateLimited.left).toBeInstanceOf(ProviderRefusedDeferred);
    if (rateLimited.left instanceof ProviderRefusedDeferred) {
      expect(rateLimited.left.wait.retryAfterMs).toBe(120_000);
    }
  }
});
