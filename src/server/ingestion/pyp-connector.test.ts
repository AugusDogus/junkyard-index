import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { PypSessionError } from "./errors";
import { PausedChunkWait } from "./paused-chunk-wait";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  decodePypLocations,
  type PypInventoryPage,
  type PypVehicleCard,
} from "./pyp-api";
import { streamPypInventory } from "./pyp-connector";
import * as directPypSession from "./pyp-direct-session";
import {
  PypHttpStatusError,
  type PypPageFetchResult,
  type PypSession,
} from "./pyp-direct-session";

const originalDirectPypSession = { ...directPypSession };
const rawLocation = {
  gyant_iid: "1265",
  gyant_id: 519,
  public_name: "Anaheim",
  slug: "1235-s-beach-boulevard",
  address: "1235 S Beach Boulevard",
  city: "Anaheim",
  state: "CA",
  postal_code: "92804-4804",
  latitude: 33.816039,
  longitude: -117.994843,
  phone: "(800) 962-2277",
  dba: "1265 PICK YOUR PART - ANAHEIM",
};
const rawLocations = Array.from({ length: 20 }, (_, index) => ({
  ...rawLocation,
  gyant_iid: String(1265 + index),
  slug: `yard-${1265 + index}`,
}));
const locations = decodePypLocations(rawLocations);
const storeCodes = locations.map((location) => location.locationCode);
const initialCursor = {
  source: "pyp" as const,
  storeCodes: null,
  storeIndex: 0 as const,
  page: 0 as const,
};

function makeCard(storeCode: string, index: number): PypVehicleCard {
  const vin = `2HGFC2F84LH${String(500000 + index).slice(-6)}`;
  return {
    yardCode: storeCode,
    title: "2020 HONDA CIVIC",
    year: "2020",
    make: "HONDA",
    model: "CIVIC",
    color: "Blue",
    stockNumber: `${storeCode}-${index}`,
    section: "Yard",
    row: "1",
    space: "2",
    vin,
    availableDate: "12/21/2026",
    images: [
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_1_front_left_corner.jpg?w=500&h=500",
    ],
    url: `https://www.pyp.com/yard-inventory/yard-${storeCode}/2020-honda-civic/${vin}`,
    partsHref: `/yard-inventory/find-parts/yard-${storeCode}?year=2020&make=HONDA&model=CIVIC`,
  };
}

function pageResult(
  storeCode: string,
  pageNumber: number, // 0-based
  vehicles: readonly PypVehicleCard[],
  hasNextPage: boolean,
): PypPageFetchResult {
  const page: PypInventoryPage = {
    storeCode,
    slug: `yard-${storeCode}`,
    pageNumber: pageNumber + 1,
    vehicles,
    hasNextPage,
    emptyLocation: vehicles.length === 0 && pageNumber === 0 && !hasNextPage,
  };
  return { kind: "page", page };
}

const sessionState: { current: PypSession | null } = { current: null };
mock.module("./pyp-direct-session", () => ({
  ...originalDirectPypSession,
  acquireDirectPypSession: () => {
    const session = sessionState.current;
    if (session === null) throw new Error("PYP test session is missing");
    return Effect.succeed(session);
  },
}));

afterAll(() => {
  mock.module("./pyp-direct-session", () => originalDirectPypSession);
});

beforeEach(() => {
  sessionState.current = null;
});

function useSession(
  fetchInventoryPage: PypSession["fetchInventoryPage"],
  codes = locations,
) {
  sessionState.current = { locations: codes, fetchInventoryPage };
}

test("starts at each store's first page and checkpoints the next page", async () => {
  const fetchPage = mock((storeCode: string, page: number) =>
    Effect.succeed(
      pageResult(
        storeCode,
        page,
        Array.from({ length: 10 }, (_, idx) => makeCard(storeCode, idx)),
        true,
      ),
    ),
  );
  useSession(fetchPage);
  const batches: number[] = [];
  const first = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 1,
      onBatch: (vehicles) =>
        Effect.sync(() => {
          batches.push(vehicles.length);
        }),
    }).pipe(Effect.scoped),
  );

  expect(fetchPage).toHaveBeenCalledWith("1265", 0);
  expect(first.status).toBe("paused");
  expect(first.count).toBe(10);
  expect(first.cursor).toEqual({
    source: "pyp",
    storeCodes,
    startedAt: expect.any(Number),
    storeIndex: 0,
    page: 1,
  });
  expect(batches).toEqual([10]);
});

test("uses lookahead concurrency on multi-page stores, ignores trailing 404s past the final page, and completes all stores", async () => {
  const fetchPage = mock((storeCode: string, page: number) => {
    if (storeCode === "1265") {
      if (page < 2) {
        return Effect.succeed(
          pageResult(storeCode, page, [makeCard(storeCode, page)], true),
        );
      }
      if (page === 2) {
        return Effect.succeed(
          pageResult(storeCode, page, [makeCard(storeCode, page)], false),
        );
      }
      return Effect.succeed<PypPageFetchResult>({
        kind: "not_found",
        storeCode,
        pageNumber: page,
      });
    }
    return Effect.succeed(pageResult(storeCode, page, [], false));
  });
  useSession(fetchPage);
  const first = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 1,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );
  const resumed = await Effect.runPromise(
    streamPypInventory({
      cursor: first.cursor,
      maxPages: 25,
      concurrency: 4,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );

  expect(fetchPage).toHaveBeenCalledWith("1265", 1);
  expect(fetchPage).toHaveBeenCalledWith("1265", 2);
  // Lookahead pages 3 & 4 returned 404 after page 2 had hasNextPage=false and were discarded cleanly.
  expect(fetchPage).toHaveBeenCalledWith("1284", 0);
  expect(resumed.status).toBe("complete");
  expect(resumed.pagesProcessed).toBe(21);
  expect(resumed.cursor).toMatchObject({ storeIndex: 20, page: 0 });
});

test("fails closed when a promised next page returns HTTP 404", async () => {
  const fetchPage = mock((storeCode: string, page: number) => {
    if (page === 0) {
      return Effect.succeed(
        pageResult(storeCode, 0, [makeCard(storeCode, 0)], true),
      );
    }
    return Effect.succeed<PypPageFetchResult>({
      kind: "not_found",
      storeCode,
      pageNumber: page,
    });
  });
  useSession(fetchPage);
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 4,
      concurrency: 4,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );

  expect(result.status).toBe("failed");
  expect(result.pagesProcessed).toBe(1);
  expect(result.cursor).toMatchObject({ storeIndex: 0, page: 1 });
  expect(result.errors[0]).toContain("HTTP 404");
});

test("completes a store cleanly when an exact multiple-of-10 final page links to an HTTP 404 next page", async () => {
  const fullPageCards = (storeCode: string, page: number) =>
    Array.from({ length: 10 }, (_, idx) =>
      makeCard(storeCode, page * 10 + idx),
    );
  const fetchPage = mock((storeCode: string, page: number) => {
    if (storeCode === "1265") {
      if (page === 0 || page === 1) {
        return Effect.succeed(
          pageResult(storeCode, page, fullPageCards(storeCode, page), true),
        );
      }
      return Effect.succeed<PypPageFetchResult>({
        kind: "not_found",
        storeCode,
        pageNumber: page,
      });
    }
    return Effect.succeed(pageResult(storeCode, page, [], false));
  });
  useSession(fetchPage);
  const batches: number[] = [];
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 30,
      concurrency: 4,
      onBatch: (vehicles) =>
        Effect.sync(() => {
          batches.push(vehicles.length);
        }),
    }).pipe(Effect.scoped),
  );

  expect(result.status).toBe("complete");
  expect(result.errors).toEqual([]);
  expect(result.count).toBe(20);
  expect(result.cursor).toMatchObject({ storeIndex: 20, page: 0 });
  expect(batches).toEqual([10, 10]);
});

test("completes a store cleanly when resuming a chunk at an exact multiple-of-10 trailing HTTP 404", async () => {
  const fetchPage = mock((storeCode: string, page: number) => {
    if (storeCode === "1265" && page >= 104) {
      return Effect.succeed<PypPageFetchResult>({
        kind: "not_found",
        storeCode,
        pageNumber: page,
      });
    }
    return Effect.succeed(pageResult(storeCode, page, [], false));
  });
  useSession(fetchPage);
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: { source: "pyp", storeCodes, storeIndex: 0, page: 104 },
      maxPages: 30,
      concurrency: 4,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );

  expect(result.status).toBe("complete");
  expect(result.errors).toEqual([]);
  expect(result.cursor).toMatchObject({ storeIndex: 20, page: 0 });
});

test("keeps the cursor on a non-deferrable direct HTTP failure", async () => {
  const fetchPage = mock((_storeCode: string, _page: number) =>
    Effect.fail(
      new PypSessionError({
        phase: "fetch",
        cause: new Error("HTTP 403"),
      }),
    ),
  );
  useSession(fetchPage);
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 1,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );

  expect(fetchPage).toHaveBeenCalledTimes(1);
  expect(result.status).toBe("failed");
  expect(result.pagesProcessed).toBe(0);
  expect(result.cursor).toEqual({
    source: "pyp",
    storeCodes,
    startedAt: expect.any(Number),
    storeIndex: 0,
    page: 0,
  });
  expect(result.errors[0]).toContain("HTTP 403");
});

test("defers with ProviderNotReadyDeferred on HTTP 429 before progress and records PausedChunkWait after progress", async () => {
  useSession(() =>
    Effect.fail(
      new PypSessionError({
        phase: "fetch",
        cause: new PypHttpStatusError(429, { retryAfterMs: 120_000 }),
      }),
    ),
  );
  const zeroProgress = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 2,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped, Effect.either),
  );
  expect(zeroProgress._tag).toBe("Left");
  if (zeroProgress._tag !== "Left") throw new Error("Expected deferral");
  expect(zeroProgress.left).toBeInstanceOf(ProviderNotReadyDeferred);

  useSession((storeCode, page) => {
    if (page === 0) {
      return Effect.succeed(
        pageResult(storeCode, 0, [makeCard(storeCode, 0)], true),
      );
    }
    return Effect.fail(
      new PypSessionError({
        phase: "fetch",
        cause: new PypHttpStatusError(429, { retryAfterMs: 120_000 }),
      }),
    );
  });
  const { result, wait } = await PausedChunkWait.around(() =>
    Effect.runPromise(
      PausedChunkWait.bind(
        streamPypInventory({
          cursor: initialCursor,
          maxPages: 4,
          concurrency: 2,
          onBatch: () => Effect.void,
        }).pipe(Effect.scoped),
      ),
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(1);
  expect(result.cursor).toMatchObject({ storeIndex: 0, page: 1 });
  expect(wait?.cooldown.retryAfterMs).toBe(120_000);
});

test("rejects a response for another store without advancing", async () => {
  useSession(() =>
    Effect.succeed(pageResult("1266", 0, [makeCard("1266", 0)], false)),
  );
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 1,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );

  expect(result.status).toBe("failed");
  expect(result.pagesProcessed).toBe(0);
  expect(result.cursor).toMatchObject({ storeIndex: 0, page: 0 });
  expect(result.errors[0]).toContain("response does not match");
});

test("rejects a changed store directory before fetching", async () => {
  const fetchPage = mock((storeCode: string, page: number) =>
    Effect.succeed(pageResult(storeCode, page, [], false)),
  );
  useSession(
    fetchPage,
    decodePypLocations([
      ...rawLocations.slice(0, -1),
      { ...rawLocation, gyant_iid: "9999", slug: "yard-9999" },
    ]),
  );
  const result = await Effect.runPromise(
    streamPypInventory({
      cursor: { source: "pyp", storeCodes, storeIndex: 1, page: 0 },
      maxPages: 1,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped, Effect.either),
  );

  expect(result._tag).toBe("Left");
  if (result._tag !== "Left") throw new Error("Expected changed-store error");
  expect(result.left.message).toContain("store list changed");
  expect(fetchPage).not.toHaveBeenCalled();
});

test("resumes yesterday's PYP checkpoint across 00:00Z within 24h and rejects crawls older than 24h", async () => {
  const yesterdayMs = Date.parse("2026-12-24T22:00:00Z");
  const todayWithin24hMs = Date.parse("2026-12-25T04:05:00Z");
  const expiredMs = yesterdayMs + 24 * 60 * 60 * 1000 + 1;

  const fetchPage = mock((storeCode: string, page: number) =>
    Effect.succeed(
      pageResult(
        storeCode,
        page,
        page === 0 ? [makeCard(storeCode, 0)] : [],
        false,
      ),
    ),
  );
  useSession(fetchPage);

  // Crawl store 0 on 2026-12-24 before midnight.
  const first = await Effect.runPromise(
    streamPypInventory({
      cursor: initialCursor,
      maxPages: 1,
      now: () => yesterdayMs,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped),
  );
  expect(first.status).toBe("paused");
  expect(first.cursor.storeCodes).not.toBeNull();

  // Overdue (>24h) resumed checkpoint fails closed without fetching or emitting.
  const callsBeforeExpired = fetchPage.mock.calls.length;
  let emittedOnExpired = false;
  const expired = await Effect.runPromise(
    streamPypInventory({
      cursor: first.cursor,
      maxPages: 25,
      now: () => expiredMs,
      onBatch: () =>
        Effect.sync(() => {
          emittedOnExpired = true;
        }),
    }).pipe(Effect.scoped, Effect.either),
  );
  expect(expired._tag).toBe("Left");
  expect(fetchPage.mock.calls.length).toBe(callsBeforeExpired);
  expect(emittedOnExpired).toBe(false);

  // Clock 6 minutes behind startedAt (>5m skew) fails closed without fetching or emitting.
  let emittedOnFutureSkew = false;
  const futureSkew = await Effect.runPromise(
    streamPypInventory({
      cursor: first.cursor,
      maxPages: 25,
      now: () => yesterdayMs - 6 * 60_000,
      onBatch: () =>
        Effect.sync(() => {
          emittedOnFutureSkew = true;
        }),
    }).pipe(Effect.scoped, Effect.either),
  );
  expect(futureSkew._tag).toBe("Left");
  expect(fetchPage.mock.calls.length).toBe(callsBeforeExpired);
  expect(emittedOnFutureSkew).toBe(false);

  // Clock 1 minute behind startedAt (within 5m tolerance) is accepted as fresh.
  const withinSkew = await Effect.runPromise(
    streamPypInventory({
      cursor: first.cursor,
      maxPages: 1,
      now: () => yesterdayMs - 60_000,
      onBatch: () => Effect.void,
    }).pipe(Effect.scoped, Effect.either),
  );
  expect(withinSkew._tag).toBe("Right");

  // Within 24h across 00:00Z resumes cleanly and completes all remaining stores.
  let emittedAfterMidnight = 0;
  const resumed = await Effect.runPromise(
    streamPypInventory({
      cursor: first.cursor,
      maxPages: 25,
      now: () => todayWithin24hMs,
      onBatch: (batch) =>
        Effect.sync(() => {
          emittedAfterMidnight += batch.length;
        }),
    }).pipe(Effect.scoped),
  );
  expect(resumed.status).toBe("complete");
  expect(emittedAfterMidnight).toBe(locations.length - 1);
});
