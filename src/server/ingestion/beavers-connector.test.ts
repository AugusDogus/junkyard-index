import { afterEach, expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import {
  BEAVERS_REQUEST_ATTEMPTS,
  BEAVERS_TRANSIENT_COOLDOWN,
  BeaversProviderError,
} from "./beavers-client";
import { streamBeaversInventoryWithRequestGate } from "./beavers-connector";
import { BeaversCursor } from "./beavers-cursor";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import { beaversTestCatalog, beaversTestDetail } from "./beavers-test-fixtures";
import type { BeaversVehicle } from "./beavers-transform";
import {
  beaversDetailUrl,
  beaversDonorId,
  beaversPage,
} from "./beavers-yard-metadata";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const direct = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
function mockInventory(
  options: {
    drift?: boolean;
    optionalStockDrift?: boolean;
    rejects?: number;
  } = {},
) {
  const requests: string[] = [];
  const reads = new Map<number, number>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      expect(init?.redirect).toBe("manual");
      const headers = { "content-type": "text/html" };
      const page = beaversPage(url);
      if (page !== null) {
        const times = (reads.get(page) ?? 0) + 1;
        reads.set(page, times);
        let html = beaversTestCatalog(page);
        if (page === 2 && times > 1) {
          if (options.drift) html = html.replaceAll("MDX", "RDX");
          if (options.optionalStockDrift)
            html = html.replace("260020", "changed");
        }
        return new Response(html, { headers });
      }
      if (beaversDonorId(url, "route"))
        return new Response("redirect", {
          status: 302,
          headers: { ...headers, location: beaversDetailUrl(url) },
        });
      const id = beaversDonorId(url, "detail");
      if (!id) throw new Error("Unexpected test donor request");
      const index = Number(id) - 10000000;
      return new Response(
        beaversTestDetail(index, index < (options.rejects ?? 1)),
        { headers },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}
async function collect(previousAcceptedCount: number | null = null) {
  let cursor: BeaversCursor = BeaversCursor.initial;
  let yards = 0,
    steps = 0,
    chunks = 0;
  const batches: BeaversVehicle[][] = [];
  while (chunks++ < 30) {
    const before = BeaversCursor.serialize(cursor);
    const result = await Effect.runPromise(
      streamBeaversInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 32,
          previousAcceptedCount,
          onYards: (values) =>
            Effect.sync(() => {
              yards += values.length;
            }),
          onBatch: (values) =>
            Effect.sync(() => {
              batches.push(values);
            }),
        },
        direct,
      ),
    );
    expect(BeaversCursor.serialize(cursor)).toBe(before);
    steps += result.pagesProcessed;
    if (result.status === "complete") return { result, batches, yards, steps };
    expect(result.count).toBe(0);
    expect(batches).toHaveLength(0);
    expect(yards).toBe(0);
    cursor = BeaversCursor.parse(BeaversCursor.serialize(result.cursor));
  }
  throw new Error("Test inventory failed to terminate");
}
test("donors and yard emit once after every opening, redirect, detail and closing control, across resumes", async () => {
  const requests = mockInventory();
  const { result, batches, yards, steps } = await collect();
  expect(result.count).toBe(259);
  expect(result.accounting).toEqual({
    recordsProcessed: 260,
    recordsRejected: 1,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(result.observedVins).toEqual(["5J8YD3H36JL100000"]);
  expect(steps).toBe(546);
  expect(requests).toHaveLength(546);
  expect(batches).toHaveLength(1);
  expect(yards).toBe(1);
  const terminal = await Effect.runPromise(
    streamBeaversInventoryWithRequestGate(
      {
        startCursor: result.cursor,
        onBatch: () => Effect.die("Terminal replay emitted"),
      },
      direct,
    ),
  );
  expect(terminal.pagesProcessed).toBe(0);
  expect(requests).toHaveLength(546);
});
// Each complete replay has its own deadline, including under shared CI load.
for (const scenario of [
  {
    name: "closing required-membership drift",
    options: { drift: true },
    previous: null,
    message: "closing required donor",
  },
  {
    name: "excessive rejects",
    options: { rejects: 27 },
    previous: null,
    message: "10%",
  },
  {
    name: "previous-run collapse",
    options: {},
    previous: 600,
    message: "50%",
  },
]) {
  test(`Beaver's ${scenario.name} never emits`, async () => {
    mockInventory(scenario.options);
    await expect(collect(scenario.previous)).rejects.toThrow(scenario.message);
  }, 15_000);
}
test("optional closing stock changes become null and preserve source admission", async () => {
  mockInventory({ optionalStockDrift: true });
  const { batches, result } = await collect();
  expect(result.count).toBe(259);
  expect(
    batches.flat().find((vehicle) => vehicle.vin === "5J8YD3H36JL100020")
      ?.stockNumber,
  ).toBeNull();
});
test("invalid durable chunk sizes and corrupt checkpoints fail before any request", async () => {
  const requests = mockInventory();
  for (const maxPages of [0, 33, NaN])
    await expect(
      Effect.runPromise(
        streamBeaversInventoryWithRequestGate(
          { maxPages, onBatch: () => Effect.die("Invalid chunk emitted") },
          direct,
        ),
      ),
    ).rejects.toThrow("chunk size");
  await expect(
    Effect.runPromise(
      streamBeaversInventoryWithRequestGate(
        {
          startCursor: { ...BeaversCursor.initial, checksum: "changed" },
          onBatch: () => Effect.die("Corrupt cursor emitted"),
        },
        direct,
      ),
    ),
  ).rejects.toThrow("checksum");
  expect(requests).toHaveLength(0);
});

function runOnTestClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(effect));
      while (fiber.unsafePoll() === null) {
        yield* Effect.promise(
          () => new Promise<void>((resolve) => setImmediate(resolve)),
        );
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
}

test("Beaver's retries transient ECONNRESET mid-crawl, preserves checkpoint on exhausted retries, and keeps 403 fail-closed", async () => {
  // 1. Mid-chunk exhausted ECONNRESET after page 1 preserves the page-1 checkpoint
  // as paused and records PausedChunkWait with BEAVERS_TRANSIENT_COOLDOWN.
  let page2Attempts = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const page = beaversPage(url);
      if (page === 1)
        return new Response(beaversTestCatalog(1), {
          headers: { "content-type": "text/html" },
        });
      if (page === 2) {
        page2Attempts++;
        throw new Error(
          "ECONNRESET: The socket connection was closed unexpectedly.",
        );
      }
      throw new Error("Unexpected request " + url);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { result: partialEither, wait } = await PausedChunkWait.around(() =>
    runOnTestClock(
      PausedChunkWait.bind(
        streamBeaversInventoryWithRequestGate(
          { maxPages: 4, onBatch: () => Effect.die("must not emit") },
          direct,
        ),
      ),
    ),
  );
  expect(page2Attempts).toBe(BEAVERS_REQUEST_ATTEMPTS);
  expect(Either.isRight(partialEither)).toBe(true);
  if (Either.isLeft(partialEither)) throw partialEither.left;
  const partial = partialEither.right;
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(1);
  expect(partial.cursor.phase).toBe("catalog");
  expect(wait).not.toBeNull();
  expect(wait?.cooldown).toEqual({
    ...BEAVERS_TRANSIENT_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(wait?.message).toContain("ECONNRESET");

  // 2. Exhausted transient timeout on page 1 of a resumed chunk propagates
  // ProviderNotReadyDeferred with BEAVERS_TRANSIENT_COOLDOWN.
  let resumedAttempts = 0;
  globalThis.fetch = Object.assign(
    async () => {
      resumedAttempts++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    { preconnect: originalFetch.preconnect },
  );
  const resumedDeferred = await runOnTestClock(
    streamBeaversInventoryWithRequestGate(
      {
        startCursor: partial.cursor,
        maxPages: 4,
        onBatch: () => Effect.die("must not emit"),
      },
      direct,
    ),
  );
  expect(resumedAttempts).toBe(BEAVERS_REQUEST_ATTEMPTS);
  expect(Either.isLeft(resumedDeferred)).toBe(true);
  if (Either.isLeft(resumedDeferred)) {
    expect(resumedDeferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    if (resumedDeferred.left instanceof ProviderNotReadyDeferred) {
      expect(ProviderChunkClock.cooldownOf(resumedDeferred.left)).toEqual({
        ...BEAVERS_TRANSIENT_COOLDOWN,
        retryAfterMs: 0,
      });
    }
  }

  // 3. Non-transient HTTP 403 mid-crawl stays fail-closed (BeaversProviderError, 1 attempt).
  let forbiddenAttempts = 0;
  globalThis.fetch = Object.assign(
    async () => {
      forbiddenAttempts++;
      return new Response("Access Denied", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const forbidden = await runOnTestClock(
    streamBeaversInventoryWithRequestGate(
      {
        startCursor: partial.cursor,
        maxPages: 4,
        onBatch: () => Effect.die("must not emit"),
      },
      direct,
    ),
  );
  expect(forbiddenAttempts).toBe(1);
  expect(Either.isLeft(forbidden)).toBe(true);
  if (Either.isLeft(forbidden)) {
    expect(forbidden.left).toBeInstanceOf(BeaversProviderError);
  }
});
