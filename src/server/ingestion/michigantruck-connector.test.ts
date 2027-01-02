import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber, Layer, Option, TestClock, TestContext } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { Config } from "./context";
import {
  streamMichigantruckInventory,
  streamMichigantruckInventoryWithRequestGate,
} from "./michigantruck-connector";
import { MichigantruckCursorSchema } from "./michigantruck-cursor";
import {
  michigantruckTestDetail,
  michigantruckTestOwnership,
  michigantruckTestPage,
  michigantruckTestRecord,
} from "./michigantruck-test-fixtures";
import {
  MICHIGANTRUCK_CATALOG,
  MICHIGANTRUCK_ORIGIN,
  MICHIGANTRUCK_SALVAGE,
} from "./michigantruck-yard-metadata";
import type { MichigantruckRecord } from "./michigantruck-record";
import { MICHIGANTRUCK_MAX_PAGES } from "./michigantruck-parser";
import { DURABLE_SOURCE_DEFINITIONS } from "./durable-source";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;
const records = () =>
  Array.from({ length: 50 }, (_, index) =>
    michigantruckTestRecord(
      index + 1,
      index === 49 ? { condition: "Complete" } : {},
    ),
  );
function mockSource(
  rows: readonly MichigantruckRecord[] = records(),
  mutate: (url: string, body: string, request: number) => string = (
    _url,
    body,
  ) => body,
) {
  const calls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const bodies = new Map<string, string>([
    [
      MICHIGANTRUCK_ORIGIN + "/contact/",
      `<html><body>${michigantruckTestOwnership}</body></html>`,
    ],
    [MICHIGANTRUCK_CATALOG, michigantruckTestPage(rows, 1)],
    [MICHIGANTRUCK_SALVAGE, michigantruckTestPage(rows, 1, true)],
  ]);
  for (let page = 2; page <= Math.ceil(rows.length / 25); page++)
    bodies.set(
      `${MICHIGANTRUCK_CATALOG}?page_number=${page}`,
      michigantruckTestPage(rows, page),
    );
  const control = rows.find((row) => row.condition === "Salvage");
  if (control) bodies.set(control.detailsUrl, michigantruckTestDetail(control));
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(url);
      inits.push(init);
      const body = bodies.get(url);
      if (body === undefined)
        throw new Error("Unexpected native request " + url);
      return new Response(
        mutate(url, body, calls.filter((call) => call === url).length),
        { headers: { "content-type": "text/html" } },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return { calls, bodies, inits };
}

test("Michigan Truck completes actual Next traversal with native controls and separate retail/reject accounting", async () => {
  const rows = records();
  rows[29] = michigantruckTestRecord(30, { model: "Other" });
  const mocked = mockSource(rows);
  let emitted = 0,
    yards = 0;
  const result = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      {
        maxPages: 2,
        onBatch: (batch) =>
          Effect.sync(() => {
            emitted += batch.length;
          }),
        onYards: () =>
          Effect.sync(() => {
            yards++;
          }),
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(48);
  expect(emitted).toBe(48);
  expect(yards).toBe(1);
  expect(result.accounting).toEqual({
    recordsProcessed: 50,
    recordsExcluded: 1,
    recordsRejected: 1,
    duplicateVehicles: 0,
  });
  expect(result.observedVins).toEqual(["1FVACXDT6B0000030"]);
  expect(mocked.calls).toHaveLength(7);
});

test("Michigan Truck serializes resume and rebuilds the retained prefix before continuation", async () => {
  const mocked = mockSource();
  const first = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
    ),
  );
  const cursor = MichigantruckCursorSchema.parse(
    JSON.parse(JSON.stringify(first.cursor)),
  );
  expect(first.status).toBe("paused");
  const last = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { startCursor: cursor, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(last.status).toBe("complete");
  expect(first.count + last.count).toBe(49);
  expect(
    mocked.calls.filter((url) => url === MICHIGANTRUCK_CATALOG),
  ).toHaveLength(3);
  const priorCalls = mocked.calls.length;
  const empty = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { startCursor: last.cursor, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(empty.count).toBe(0);
  expect(mocked.calls).toHaveLength(priorCalls);
});

test("Michigan Truck rejects forged cursors and native payload drift before resumed writes", async () => {
  const mocked = mockSource();
  const first = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
    ),
  );
  if (first.cursor.phase !== "pages")
    throw new Error("Expected page checkpoint");
  expect(
    MichigantruckCursorSchema.safeParse({
      ...first.cursor,
      emitted: first.cursor.emitted + 1,
    }).success,
  ).toBe(false);
  const forged = {
    ...first.cursor,
    seen: first.cursor.seen.map((row, index) =>
      index === 0 && row.status === "available"
        ? { ...row, identity: "a".repeat(64) }
        : row,
    ),
  };
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        {
          startCursor: forged,
          onBatch: () => Effect.fail(new Error("must not emit")),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("rebuilt native prefix");
  const body = mocked.bodies.get(MICHIGANTRUCK_CATALOG);
  if (!body) throw new Error("Missing fixture");
  mocked.bodies.set(
    MICHIGANTRUCK_CATALOG,
    body.replace("photo-1.webp", "photo-changed.webp"),
  );
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        {
          startCursor: first.cursor,
          onBatch: () => Effect.fail(new Error("must not emit")),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("payload changed");
});

test("Michigan Truck blocks final full-traversal drift before terminal callback", async () => {
  mockSource(records(), (url, body, request) =>
    url === MICHIGANTRUCK_CATALOG && request > 1
      ? body.replace("photo-1.webp", "photo-changed.webp")
      : body,
  );
  let batches = 0;
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        {
          maxPages: 2,
          onBatch: () =>
            Effect.sync(() => {
              batches++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("previously consumed");
  expect(batches).toBe(1);
});

test("Michigan Truck keeps cumulative rejection quality across checkpoints and detects conflicting identities", async () => {
  const bad = records();
  for (let i = 0; i < 6; i++)
    bad[i + 1] = michigantruckTestRecord(i + 2, { model: "Other" });
  mockSource(bad);
  const first = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
    ),
  );
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { startCursor: first.cursor, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("10%");
  const conflicting = records();
  conflicting[29] = michigantruckTestRecord(30, {
    vin: "1FVACXDT6B0000001",
    model: "OTHER MODEL",
  });
  mockSource(conflicting);
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { maxPages: 2, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("conflicting");
});

test("Michigan Truck callback failures return no advanced checkpoint or later writes", async () => {
  const mocked = mockSource();
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { maxPages: 2, onBatch: () => Effect.fail(new Error("batch failed")) },
        gate,
      ),
    ),
  ).rejects.toThrow("batch failed");
  expect(mocked.calls.some((url) => url.includes("page_number=2"))).toBe(false);
  mockSource();
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        {
          maxPages: 2,
          onBatch: () => Effect.void,
          onYards: () => Effect.fail(new Error("yard failed")),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("yard failed");
});

test("Michigan Truck invalid budgets make no requests and HTTP denial is never retried", async () => {
  const mocked = mockSource();
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { maxPages: 0, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("1-25");
  expect(mocked.calls).toEqual([]);
  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return new Response("Forbidden", { status: 403 });
    },
    { preconnect: originalFetch.preconnect },
  );
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("403");
  expect(calls).toBe(1);
});

test("Michigan Truck reads the whole native catalog in one chunk, so a run needs one chunk", () => {
  expect(DURABLE_SOURCE_DEFINITIONS.michigantruck.maxPagesPerChunk).toBe(
    MICHIGANTRUCK_MAX_PAGES,
  );
});

const catalogOf = (length: number) =>
  Array.from({ length }, (_, index) => michigantruckTestRecord(index + 1));

test("Michigan Truck reads past the old eight-page cap up to the 25-page cap in one chunk", async () => {
  for (const [total, pages] of [
    [201, 9],
    [MICHIGANTRUCK_MAX_PAGES * 25, MICHIGANTRUCK_MAX_PAGES],
  ] as const) {
    const mocked = mockSource(catalogOf(total));
    const result = await Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        { maxPages: MICHIGANTRUCK_MAX_PAGES, onBatch: () => Effect.void },
        gate,
      ),
    );
    expect(result).toMatchObject({
      status: "complete",
      count: total,
      pagesProcessed: pages,
    });
    expect(mocked.calls).toHaveLength(2 * pages + 3);
  }
});

test("Michigan Truck resumes from its largest checkpoint within the request limit", async () => {
  const mocked = mockSource(catalogOf(MICHIGANTRUCK_MAX_PAGES * 25));
  const first = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      { maxPages: MICHIGANTRUCK_MAX_PAGES - 1, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(first.status).toBe("paused");
  const firstCalls = mocked.calls.length;
  const last = await Effect.runPromise(
    streamMichigantruckInventoryWithRequestGate(
      {
        startCursor: MichigantruckCursorSchema.parse(
          JSON.parse(JSON.stringify(first.cursor)),
        ),
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  expect(last).toMatchObject({ status: "complete", count: 25 });
  expect(mocked.calls.length - firstCalls).toBe(
    2 * MICHIGANTRUCK_MAX_PAGES + 3,
  );
});

test("Michigan Truck stops at the first page of a catalog beyond the 25-page cap", async () => {
  const mocked = mockSource(catalogOf(MICHIGANTRUCK_MAX_PAGES * 25 + 1));
  let batches = 0;
  await expect(
    Effect.runPromise(
      streamMichigantruckInventoryWithRequestGate(
        {
          maxPages: MICHIGANTRUCK_MAX_PAGES,
          onBatch: () =>
            Effect.sync(() => {
              batches++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("exceeded its budget");
  expect(batches).toBe(0);
  expect(mocked.calls).toEqual([
    MICHIGANTRUCK_ORIGIN + "/contact/",
    MICHIGANTRUCK_CATALOG,
  ]);
});

test("Michigan Truck ends a stalled chunk before the Worker's container chunk timeout", async () => {
  // CONTAINER_CHUNK_TIMEOUT_MS in edge/apps/hosted/cloud/src/ingestion-worker.ts
  const workerChunkTimeoutMs = 240_000;
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        Effect.flip(
          streamMichigantruckInventoryWithRequestGate(
            { onBatch: () => Effect.void },
            gate,
            { lease: Effect.void, open: Effect.never },
          ),
        ),
      );
      yield* TestClock.adjust(workerChunkTimeoutMs - 1);
      const ended = yield* Fiber.poll(fiber);
      yield* Fiber.interrupt(fiber);
      return Option.isSome(ended) ? yield* ended.value : null;
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(error?.message).toContain("Three-minute limit exceeded");
});

const configWithProxy = (ingestionProxyUrl: string) =>
  Layer.succeed(Config, {
    betterStackHeartbeatUrl: undefined,
    // Without browser keys, opening a remote session fails the chunk.
    hyperbrowserApiKey: "",
    kernelApiKey: undefined,
    ingestionProxyUrl,
  });

test("Michigan Truck treats a blank proxy URL as unset and never reads the site directly", async () => {
  const mocked = mockSource(catalogOf(1));
  const exit = await Effect.runPromiseExit(
    streamMichigantruckInventory({ onBatch: () => Effect.void }).pipe(
      Effect.provide(configWithProxy("  \n")),
    ),
  );
  expect(exit._tag).toBe("Failure");
  expect(mocked.calls).toEqual([]);
});

test("Michigan Truck reads a whole chunk through one sticky residential address as JunkyardIndex/1.0 without a browser session", async () => {
  const mocked = mockSource(catalogOf(1));
  const session = BrowserProfiles.createSession();
  const proxy = `http://user_proxy:secretPass99_session-${session.sessionId}@core-residential.evomi.com:1000/`;
  const result = await BrowserProfiles.withSession(
    () =>
      Effect.runPromise(
        streamMichigantruckInventory({ onBatch: () => Effect.void }).pipe(
          Effect.provide(
            configWithProxy(
              "http://user_proxy:secretPass99@core-residential.evomi.com:1000",
            ),
          ),
        ),
      ),
    session,
  );
  expect(result).toMatchObject({ status: "complete", count: 1 });
  expect(mocked.calls).toHaveLength(5);
  for (const init of mocked.inits) {
    expect(init).toMatchObject({ proxy, redirect: "manual" });
    expect(new Headers(init?.headers).get("user-agent")).toBe(
      "JunkyardIndex/1.0",
    );
  }
}, 15_000);
