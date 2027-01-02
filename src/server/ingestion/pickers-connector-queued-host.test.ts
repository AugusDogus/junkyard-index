import { afterEach, expect, spyOn, test } from "bun:test";
import { Effect, Either } from "effect";
import { streamPickersInventoryWithRequestGate } from "./pickers-connector";
import { PickersCursor } from "./pickers-cursor";
import { ProviderTurnDeferred } from "./provider-chunk-clock";
import { runWithQueuedHost } from "./provider-host-test-support";
import type { PickersCanonicalVehicle } from "./pickers-transform";
import { PICKERS_CONFIG_URL } from "./pickers-yard-metadata";
import {
  identityGate,
  queuedTransport,
  pickersChunk,
  reparse,
} from "./pickers-connector-test-support";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

test("Pickers keeps advancing when every VinPlus request waits minutes for a shared host turn", async () => {
  // Production VinPlus queue on 2026-11-19: about 20 sources shared one lease,
  // so each config and search waited about 150 s for its turn. A resumed
  // query chunk needs its config guard and a search before it can advance.
  const mock = queuedTransport();
  let cursor: PickersCursor = PickersCursor.initial;
  const pages: number[] = [];
  const batches: PickersCanonicalVehicle[][] = [];
  while (cursor.phase !== "complete") {
    const chunk = await runWithQueuedHost(
      streamPickersInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 16,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              batches.push(vehicles);
            }),
        },
        identityGate,
      ),
      { turnWaitMs: 60_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    pages.push(chunk.result.right.pagesProcessed);
    cursor = PickersCursor.parse(
      PickersCursor.serialize(chunk.result.right.cursor),
    );
    // Every chunk returns its checkpoint and releases each lease in time.
    expect(chunk.elapsedMs).toBeLessThanOrEqual(3 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
  }
  // Native opening, three query chunks of two turns, native closing, then one
  // chunk per bookend: the second bookend's turn ends too late for the closing
  // owner and app reads to end by the chunk's horizon.
  expect(pages).toEqual([1, 2, 2, 2, 1, 1, 1]);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(6);
  // A turn too late for the closing reads makes no request.
  expect(cursor.state.requests).toBe(mock.calls.length);
}, 120_000);

test("a resumed chunk still validates its prefetched first search after its turn outlasts the 155 s soft check", async () => {
  queuedTransport();
  const opening = await Effect.runPromise(pickersChunk(PickersCursor.initial));
  const cursor = reparse(opening);
  expect(cursor).toMatchObject({ phase: "queries", next: 0 });
  // The config and first search share one turn; in production its queue wait
  // passes the wall-clock soft check before the first control runs.
  const real = Date.now.bind(Date);
  let queued = false;
  const fetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === PICKERS_CONFIG_URL) queued = true;
      return fetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );
  const now = spyOn(Date, "now").mockImplementation(
    () => real() + (queued ? 160_000 : 0),
  );
  try {
    const resumed = await Effect.runPromise(pickersChunk(cursor));
    expect(resumed.pagesProcessed).toBe(1);
    expect(reparse(resumed)).toMatchObject({ phase: "queries", next: 1 });
  } finally {
    now.mockRestore();
    globalThis.fetch = fetch;
  }
}, 60_000);

test("a late VinPlus turn defers or checkpoints instead of starting Pickers origin requests that cannot end before the chunk's horizon", async () => {
  const mock = queuedTransport();
  const origin = () =>
    mock.calls.filter(
      (call) =>
        !call.url.startsWith(PICKERS_CONFIG_URL.split("/api/")[0] ?? ""),
    ).length;
  // A start chunk whose config turn arrives at about 326 s defers without a
  // native make control.
  const start = await runWithQueuedHost(pickersChunk(PickersCursor.initial), {
    turnWaitMs: 325_000,
  });
  expect(Either.isLeft(start.result) && start.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(mock.calls.some((call) => call.init?.method === "POST")).toBe(false);
  // The turn gave up its place instead of spending a VinPlus read.
  expect(start.turns).toHaveLength(0);
  // Reach the bookends without a queue.
  let cursor: PickersCursor = PickersCursor.initial;
  while (cursor.phase !== "bookends")
    cursor = reparse(await Effect.runPromise(pickersChunk(cursor)));
  expect(cursor.next).toBe(0);
  // The last bookend's turn arrives too late for the closing owner and app
  // reads, so the chunk checkpoints after the first bookend.
  let before = origin();
  const late = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: (turn) => (turn === 0 ? 1_000 : 320_000),
  });
  if (Either.isLeft(late.result)) throw late.result.left;
  expect(late.result.right.status).toBe("paused");
  expect(late.result.right.pagesProcessed).toBe(1);
  expect(late.turns).toHaveLength(1);
  cursor = reparse(late.result.right);
  expect(cursor).toMatchObject({ phase: "bookends", next: 1 });
  // Only the resumed native form guard, before the turn.
  expect(origin() - before).toBe(1);
  // Resumed at the last bookend, a late turn defers the chunk.
  before = origin();
  const deferred = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 325_000,
  });
  expect(Either.isLeft(deferred.result) && deferred.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(deferred.turns).toHaveLength(0);
  expect(origin() - before).toBe(1);
  // A timely turn completes the crawl from the same checkpoint.
  const batches: unknown[][] = [];
  const done = await runWithQueuedHost(pickersChunk(cursor, batches), {
    turnWaitMs: 1_000,
  });
  if (Either.isLeft(done.result)) throw done.result.left;
  expect(done.result.right.status).toBe("complete");
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(6);
}, 120_000);

test("a VinPlus turn granted in time whose requests run long defers or checkpoints instead of starting Pickers origin requests that cannot end before the chunk's horizon", async () => {
  // Each turn arrives inside its wait budget, but its VinPlus requests take
  // 19 s each against a 5 s estimate, so the Pickers origin reads after it no
  // longer fit before the chunk's turn horizon.
  const mock = queuedTransport();
  const vinplus = PICKERS_CONFIG_URL.split("/api/")[0] ?? "";
  const origin = () =>
    mock.calls.filter((call) => !call.url.startsWith(vinplus)).length;
  const slow = {
    requestMs: (url: string) => (url.startsWith(vinplus) ? 19_000 : 0),
  };
  // A start chunk's config turn arrives at about 300 s and ends at about
  // 322 s: no native make control fits.
  const start = await runWithQueuedHost(pickersChunk(PickersCursor.initial), {
    turnWaitMs: 120_000,
    ...slow,
  });
  expect(Either.isLeft(start.result) && start.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(start.turns).toHaveLength(1);
  expect(mock.calls.some((call) => call.init?.method === "POST")).toBe(false);
  let cursor: PickersCursor = PickersCursor.initial;
  while (cursor.phase !== "bookends")
    cursor = reparse(await Effect.runPromise(pickersChunk(cursor)));
  expect(cursor.next).toBe(0);
  // After the first bookend, the last bookend's turn arrives late enough that
  // the closing owner and app reads do not fit before the 160 s turn horizon,
  // so the chunk checkpoints after the first bookend.
  let before = origin();
  const advanced = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: (turn) => (turn === 0 ? 1_000 : 58_000),
    ...slow,
  });
  if (Either.isLeft(advanced.result)) throw advanced.result.left;
  expect(advanced.result.right.pagesProcessed).toBe(1);
  expect(advanced.turns).toHaveLength(2);
  cursor = reparse(advanced.result.right);
  expect(cursor).toMatchObject({ phase: "bookends", next: 1 });
  // Only the resumed native form guard.
  expect(origin() - before).toBe(1);
  // Resumed at the last bookend, the config and search turn arrives at about
  // 91 s and ends at about 133 s: the chunk defers.
  before = origin();
  const deferred = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 90_000,
    ...slow,
  });
  expect(Either.isLeft(deferred.result) && deferred.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(deferred.turns).toHaveLength(1);
  expect(origin() - before).toBe(1);
  // A timely turn completes the crawl from the same checkpoint.
  const done = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 1_000,
    ...slow,
  });
  if (Either.isLeft(done.result)) throw done.result.left;
  expect(done.result.right.status).toBe("complete");
}, 120_000);
