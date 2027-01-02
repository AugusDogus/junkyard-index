import { afterEach, expect, spyOn, test } from "bun:test";
import {
  Duration,
  Effect,
  Fiber,
  Option,
  TestClock,
  TestContext,
} from "effect";
import {
  HOLLANDERSTORES_CHUNK_CONCURRENCY,
  HOLLANDERSTORES_CHUNK_WALL_LIMIT,
  streamHollanderstoresInventory,
} from "./hollanderstores-connector";
import { DURABLE_SOURCE_DEFINITIONS } from "./durable-source";
import { streamHollanderstoresDurableInventory } from "./hollanderstores-durable";
import { HollanderstoresDurableCursor } from "./hollanderstores-durable-cursor";
import { HollanderstoresCursor } from "./hollanderstores-cursor";
import { hollanderstoresFixture } from "./hollanderstores-test-fixtures";
import { validationRejectionKind } from "./ingestion-validation";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import {
  decodeHollanderstoresBatch,
  fetchAndParseHollanderstoresPage,
  fetchHollanderstoresPage,
  HOLLANDERSTORES_HTML_TIMEOUT_MS,
  HOLLANDERSTORES_VPIC_TIMEOUT_MS,
  HOLLANDERSTORES_VPIC_URL,
  HollanderstoresProviderError,
} from "./hollanderstores-client";
import {
  HOLLANDERSTORES_SOLO_YARD_MINIMUM,
  HOLLANDERSTORES_YARDS,
  hollanderstoresIsSoloYard,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";
import { parseHollanderstoresRoster } from "./hollanderstores-parser";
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

test("Milford Motors keeps stable location code milfordmotorsus while fetching its renamed milfordparts storefront", async () => {
  const milford = HOLLANDERSTORES_YARDS.find(
    (yard) => yard.code === "milfordmotorsus",
  );
  if (!milford) throw new Error("Missing Milford Motors yard metadata");
  expect(milford.websiteUrl).toBe("https://milfordparts.hollanderstores.com/");
  expect(milford.tenant).toBe("8566");

  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe(
          "https://milfordparts.hollanderstores.com/VehicleDealerSearch",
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

  expect(await Effect.runPromise(fetchHollanderstoresPage(milford, gate))).toBe(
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

test("a stalled durable card POST is cancelled and preserves the hung yard before the chunk deadline", async () => {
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
  const result = await Effect.runPromise(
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
  expect(result.status).toBe("paused");
  expect(result.count).toBe(0);
  expect(result.cursor.preserved).toEqual([HOLLANDERSTORES_YARDS[0].code]);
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
          A: 1,
          B: 2,
          C: 3,
          D: 4,
          E: 5,
          F: 6,
          G: 7,
          H: 8,
          J: 1,
          K: 2,
          L: 3,
          M: 4,
          N: 5,
          P: 7,
          R: 9,
          S: 2,
          T: 3,
          U: 4,
          V: 5,
          W: 6,
          X: 7,
          Y: 8,
          Z: 9,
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
  const result = await Effect.runPromise(
    cachedHollanderstoresMakes(vins, cache),
  );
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

test("Hollander timeouts and chunk wall limit stay strictly inside the 240 s container RPC timeout", async () => {
  expect(HOLLANDERSTORES_HTML_TIMEOUT_MS).toBe(120_000);
  expect(HOLLANDERSTORES_VPIC_TIMEOUT_MS).toBe(60_000);
  expect(Duration.toMillis(HOLLANDERSTORES_CHUNK_WALL_LIMIT)).toBe(180_000);
  expect(Duration.toMillis(HOLLANDERSTORES_CHUNK_WALL_LIMIT)).toBeLessThan(
    240_000,
  );
  // Stalled POST aborts at 120 s and isolates the hung yard before 180 s (never reaching 240 s).
  const signals: AbortSignal[] = [];
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (_url: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Expected abortable POST");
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
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.either(
          streamHollanderstoresInventory({
            maxPages: 1,
            decodeBatch: () => Effect.die("Unexpected decode"),
            onBatch: () => Effect.die("Partial census must not publish"),
          }),
        ),
      );
      yield* TestClock.adjust("125 seconds");
      const polled = yield* Fiber.poll(fiber);
      expect(Option.isSome(polled)).toBe(true);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(exit._tag).toBe("Right");
  if (exit._tag === "Right") {
    expect(exit.right.status).toBe("paused");
    expect(exit.right.cursor.preserved?.map((y) => y.code)).toEqual([
      HOLLANDERSTORES_YARDS[0].code,
    ]);
    expect(exit.right.cursor.preserved?.[0]?.reason).toContain("120 seconds");
  }
  expect(signals.map((s) => s.aborted)).toEqual([true]);
});

test("large yards run solo so they never stack concurrently or discard smaller batch neighbors", async () => {
  expect(HOLLANDERSTORES_SOLO_YARD_MINIMUM).toBe(1_000);
  for (const code of ["pascoauto", "strickerauto", "autorecycling"]) {
    const yard = HOLLANDERSTORES_YARDS.find((y) => y.code === code);
    expect(yard).toBeDefined();
    if (yard) expect(hollanderstoresIsSoloYard(yard)).toBe(true);
  }
  for (const code of ["rainbowauto", "awcaw", "leblancsauto"]) {
    const yard = HOLLANDERSTORES_YARDS.find((y) => y.code === code);
    expect(yard).toBeDefined();
    if (yard) expect(hollanderstoresIsSoloYard(yard)).toBe(false);
  }

  // Start at index 48 (rainbowauto, pascoauto [solo], awcaw, strickerauto [solo]).
  const minimalPages = HOLLANDERSTORES_YARDS.slice(0, 48).map((yard) => ({
    yard: yard.code,
    total: 1,
    rows: [
      {
        displayYear: "'13",
        make: "ACURA",
        model: "RDX",
        stock: "s1",
        vin: "5J8TB4H35DL015046",
        url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
      },
    ],
  }));
  const { checksum, ...initial } = HollanderstoresCursor.initial(null);
  expect(checksum).toBeString();
  const start48 = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "opening",
    startedAt: Date.now() - 1_000,
    pages: minimalPages,
    requests: 48,
  });

  const makeCardHtml = (yard: HollanderstoresYard) =>
    `<html><body><a class="hpdcLogo">${yard.logo.replaceAll("&", "&amp;")}</a>` +
    `<p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder">` +
    `<span>&#39;13 ACURA RDX</span><li>VIN 5J8TB4H35DL015046</li><li>Stock# s1</li>` +
    `<a href="/VehicleDealerShowParts/${yard.tenant}/1">View Parts</a></div></body></html>`;

  let inFlight = 0;
  const observedConcurrency = new Map<string, number>();
  const completed = await Effect.runPromise(
    streamHollanderstoresInventory({
      startCursor: start48,
      maxPages: 4,
      readPage: (yard) =>
        Effect.promise(async () => {
          inFlight++;
          observedConcurrency.set(
            yard.code,
            Math.max(observedConcurrency.get(yard.code) ?? 0, inFlight),
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight--;
          return makeCardHtml(yard);
        }),
      decodeBatch: () => Effect.die("Unexpected decode"),
      onBatch: () => Effect.die("Partial census must not publish"),
    }),
  );
  expect(completed.pagesProcessed).toBe(4);
  expect(observedConcurrency.get("rainbowauto")).toBe(1);
  expect(observedConcurrency.get("pascoauto")).toBe(1);
  expect(observedConcurrency.get("awcaw")).toBe(1);
  expect(observedConcurrency.get("strickerauto")).toBe(1);

  // If pascoauto defers after rainbowauto completes, rainbowauto is preserved.
  const partial = await Effect.runPromise(
    streamHollanderstoresInventory({
      startCursor: start48,
      maxPages: 4,
      readPage: (yard) =>
        yard.code === "pascoauto"
          ? Effect.fail(
              new ProviderTurnDeferred({
                host: "pascoauto.hollanderstores.com",
                stage: "allowance",
                elapsedMs: 120_000,
                queuedMs: 0,
              }),
            )
          : Effect.succeed(makeCardHtml(yard)),
      decodeBatch: () => Effect.die("Unexpected decode"),
      onBatch: () => Effect.die("Partial census must not publish"),
    }),
  );
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(1);
  expect(partial.cursor.pages.length).toBe(49);
  expect(partial.cursor.pages[48]?.yard).toBe("rainbowauto");
});

test("streaming card parser matches full-string parse across tiny chunk splits and fails deterministically without transport retries", async () => {
  const yard = HOLLANDERSTORES_YARDS[2]; // standardauto
  const html = hollanderstoresFixture(yard.code);
  const expected = parseHollanderstoresRoster(html, yard, 1);
  const bytes = Buffer.from(html, "utf8");

  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // Prime chunk size splits comments, script tags, card divs, and entities.
            for (let off = 0; off < bytes.byteLength; off += 17) {
              controller.enqueue(
                bytes.subarray(off, Math.min(off + 17, bytes.byteLength)),
              );
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-length": String(bytes.byteLength),
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  const streamed = await Effect.runPromise(
    fetchAndParseHollanderstoresPage(yard, gate, 1),
  );
  expect(streamed).toEqual(expected);

  // A grammar mismatch fails deterministically in 1 attempt (no 20s transport retry loop).
  let grammarCalls = 0;
  fetchMock.mockRestore();
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        grammarCalls++;
        return new Response(
          html.replace("Standard Auto Parts</a>", "Other Yard</a>"),
          { headers: { "content-type": "text/html" } },
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const failed = await Effect.runPromise(
    Effect.either(fetchAndParseHollanderstoresPage(yard, gate, 1)),
  );
  expect(failed._tag).toBe("Left");
  if (failed._tag === "Left") {
    expect(validationRejectionKind(failed.left)).toBe("deterministic");
  }
  expect(grammarCalls).toBe(1);
});

test("real client isolates a hung yard (>120s) or slow 504 yard while healthy siblings advance cleanly across chunks", async () => {
  const byHost = new Map(
    HOLLANDERSTORES_YARDS.map((y) => [new URL(y.websiteUrl).host, y]),
  );
  const minimalCard = (yard: HollanderstoresYard) =>
    `<html><body><a class="hpdcLogo">${yard.logo.replaceAll("&", "&amp;")}</a>` +
    `<p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder">` +
    `<span>&#39;13 ACURA RDX</span><li>VIN 5J8TB4H35DL015046</li><li>Stock# s1</li>` +
    `<a href="/VehicleDealerShowParts/${yard.tenant}/1">View Parts</a></div></body></html>`;

  const runChunkWithVirtualClock = async (
    startCursor: HollanderstoresCursor,
    maxPages: number,
    plan: (
      yard: HollanderstoresYard,
    ) => "ok" | "hang" | { readonly status: number; readonly afterMs: number },
  ) => {
    let virtualNow = 0;
    const called: string[] = [];
    fetchMock?.mockRestore();
    fetchMock = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const yard = byHost.get(new URL(String(input)).host);
          if (!yard) return Promise.reject(new Error("Unexpected host"));
          called.push(yard.code);
          const action = plan(yard);
          if (action === "ok") {
            return Promise.resolve(
              new Response(minimalCard(yard), {
                headers: { "content-type": "text/html" },
              }),
            );
          }
          const deliverAt =
            action === "hang" ? Infinity : virtualNow + action.afterMs;
          return new Promise<Response>((resolve, reject) => {
            let timer: ReturnType<typeof setInterval> | null = null;
            if (action !== "hang") {
              timer = setInterval(() => {
                if (virtualNow >= deliverAt) {
                  if (timer !== null) clearInterval(timer);
                  resolve(
                    new Response("upstream error", {
                      status: action.status,
                      headers: { "content-type": "text/html" },
                    }),
                  );
                }
              }, 0);
            }
            init?.signal?.addEventListener(
              "abort",
              () => {
                if (timer !== null) clearInterval(timer);
                reject(init.signal?.reason);
              },
              { once: true },
            );
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamHollanderstoresInventory({
            startCursor,
            maxPages,
            decodeBatch: () => Effect.die("No blank makes in minimal cards"),
            onBatch: () => Effect.die("Opening chunks cannot publish"),
          }),
        );
        for (let step = 0; step < 200; step++) {
          if (Option.isSome(yield* Fiber.poll(fiber))) break;
          yield* TestClock.adjust("1 seconds");
          virtualNow += 1_000;
          yield* Effect.promise(
            () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
          );
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );
    return { result, called, elapsedMs: virtualNow };
  };

  // 1) Hung yard 0 with maxPages: 8 isolates yard 0 at 120s, saves yards 1..3,
  //    and pauses before sending batch 2 (yards 4..7) because only 60s remain.
  const hangChunk1 = await runChunkWithVirtualClock(
    HollanderstoresCursor.initial(),
    8,
    (yard) => (yard.code === HOLLANDERSTORES_YARDS[0].code ? "hang" : "ok"),
  );
  expect(hangChunk1.result.status).toBe("paused");
  expect(hangChunk1.result.pagesProcessed).toBe(4);
  expect(hangChunk1.result.cursor.preserved?.map((y) => y.code)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);
  expect(hangChunk1.result.cursor.preserved?.[0]?.reason).toContain(
    "120 seconds",
  );
  expect(hangChunk1.result.cursor.pages.map((p) => p.yard)).toEqual(
    HOLLANDERSTORES_YARDS.slice(1, 4).map((y) => y.code),
  );
  // Batch 2 never sent a network request when room was exhausted.
  expect(hangChunk1.called).not.toContain(HOLLANDERSTORES_YARDS[4].code);

  // Next chunk starts cleanly at yard 4 and advances through yards 4..11.
  const hangChunk2 = await runChunkWithVirtualClock(
    hangChunk1.result.cursor,
    8,
    (yard) => (yard.code === HOLLANDERSTORES_YARDS[0].code ? "hang" : "ok"),
  );
  expect(hangChunk2.result.status).toBe("paused");
  expect(hangChunk2.result.pagesProcessed).toBe(8);
  expect(hangChunk2.result.cursor.pages).toHaveLength(11);
  expect(hangChunk2.result.cursor.preserved?.map((y) => y.code)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);

  // 2) Slow HTTP 504 after 30s (exhausting retry room after 2 attempts at ~80s)
  //    isolates yard 0 instead of looping ProviderTurnDeferred across chunks.
  const slow504 = await runChunkWithVirtualClock(
    HollanderstoresCursor.initial(),
    4,
    (yard) =>
      yard.code === HOLLANDERSTORES_YARDS[0].code
        ? { status: 504, afterMs: 30_000 }
        : "ok",
  );
  expect(slow504.result.status).toBe("paused");
  expect(slow504.result.pagesProcessed).toBe(4);
  expect(slow504.result.cursor.preserved?.map((y) => y.code)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);
  expect(slow504.result.cursor.preserved?.[0]?.reason).toContain(
    "received 504",
  );
  expect(slow504.result.cursor.pages.map((p) => p.yard)).toEqual(
    HOLLANDERSTORES_YARDS.slice(1, 4).map((y) => y.code),
  );
});

test("brief one-off HTTP 503 retries once and recovers, while persistent HTTP 503 isolates only that yard", async () => {
  const byHost = new Map(
    HOLLANDERSTORES_YARDS.map((y) => [new URL(y.websiteUrl).host, y]),
  );
  const minimalCard = (yard: HollanderstoresYard) =>
    `<html><body><a class="hpdcLogo">${yard.logo.replaceAll("&", "&amp;")}</a>` +
    `<p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder">` +
    `<span>&#39;13 ACURA RDX</span><li>VIN 5J8TB4H35DL015046</li><li>Stock# s1</li>` +
    `<a href="/VehicleDealerShowParts/${yard.tenant}/1">View Parts</a></div></body></html>`;

  // 1) One-off 503 on yard 0 recovers on its single retry and preserves 0 yards.
  const attemptsByYard = new Map<string, number>();
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const yard = byHost.get(new URL(String(input)).host);
        if (!yard) throw new Error("Unexpected host");
        const count = (attemptsByYard.get(yard.code) ?? 0) + 1;
        attemptsByYard.set(yard.code, count);
        if (yard.code === HOLLANDERSTORES_YARDS[0].code && count === 1) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(minimalCard(yard), {
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const recovered = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        streamHollanderstoresInventory({
          maxPages: 4,
          decodeBatch: () => Effect.die("No decode"),
          onBatch: () => Effect.die("Partial cannot publish"),
        }),
      );
      yield* TestClock.adjust("15 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(recovered.status).toBe("paused");
  expect(recovered.cursor.preserved).toBeUndefined();
  expect(recovered.cursor.pages.map((p) => p.yard)).toEqual(
    HOLLANDERSTORES_YARDS.slice(0, 4).map((y) => y.code),
  );
  expect(attemptsByYard.get(HOLLANDERSTORES_YARDS[0].code)).toBe(2);

  // 2) Persistent 503 on yard 0 fails after 2 attempts and isolates only yard 0.
  attemptsByYard.clear();
  fetchMock.mockRestore();
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const yard = byHost.get(new URL(String(input)).host);
        if (!yard) throw new Error("Unexpected host");
        const count = (attemptsByYard.get(yard.code) ?? 0) + 1;
        attemptsByYard.set(yard.code, count);
        if (yard.code === HOLLANDERSTORES_YARDS[0].code) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(minimalCard(yard), {
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const isolated = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        streamHollanderstoresInventory({
          maxPages: 4,
          decodeBatch: () => Effect.die("No decode"),
          onBatch: () => Effect.die("Partial cannot publish"),
        }),
      );
      yield* TestClock.adjust("15 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(isolated.status).toBe("paused");
  expect(attemptsByYard.get(HOLLANDERSTORES_YARDS[0].code)).toBe(2);
  expect(isolated.cursor.preserved?.map((y) => y.code)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);
  expect(isolated.cursor.preserved?.[0]?.reason).toContain("503");
  expect(isolated.cursor.pages.map((p) => p.yard)).toEqual(
    HOLLANDERSTORES_YARDS.slice(1, 4).map((y) => y.code),
  );
});
