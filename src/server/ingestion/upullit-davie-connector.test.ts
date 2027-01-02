import { describe, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import {
  PROVIDER_CHUNK_WALL_LIMIT,
  ProviderChunkClock,
} from "./provider-chunk-clock";
import {
  streamUpullitDavieInventoryFromSource,
  type UpullitDaviePageSource,
  UPULLIT_DAVIE_MAX_CATALOG_PAGES,
  UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS,
} from "./upullit-davie-connector";
import type { UpullitDaviePage } from "./upullit-davie-client";
import type { CanonicalVehicle } from "./types";

function providerVehicle(index: number) {
  return {
    id: `vehicle-${index}`,
    stockNumber: `U${String(index).padStart(6, "0")}`,
    vin: `VIN${String(index).padStart(14, "0")}`,
    year: 2012,
    make: "HONDA",
    model: "ACCORD",
    trim: null,
    color: null,
    engine: null,
    transmission: null,
    dateArrived: "2026-08-19T09:13:47.077Z",
    row: String(index),
    space: null,
    imageUrl: null,
  };
}

function pageSource(
  fetchPage: (pageNumber: number) => UpullitDaviePage,
): UpullitDaviePageSource {
  return {
    fetchPage: (pageNumber) => Effect.sync(() => fetchPage(pageNumber)),
  };
}

describe("U Pull It Davie catalog streaming", () => {
  test("resumes from a durable page cursor and validates the final count", async () => {
    const requestedPages: number[] = [];
    const source = pageSource((page) => {
      requestedPages.push(page);
      const start = (page - 1) * 2;
      const vehicles =
        page < 3
          ? [providerVehicle(start), providerVehicle(start + 1)]
          : [providerVehicle(start)];
      return { vehicles, totalCount: 5, page, pageSize: 2, totalPages: 3 };
    });

    const firstBatches: CanonicalVehicle[][] = [];
    const first = await Effect.runPromise(
      streamUpullitDavieInventoryFromSource(
        {
          maxPages: 2,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              firstBatches.push(vehicles);
            }),
        },
        source,
      ),
    );
    expect(first).toMatchObject({
      status: "paused",
      pagesProcessed: 2,
      count: 4,
      cursor: {
        page: 3,
        totalPages: 3,
        totalCount: 5,
        recordsProcessed: 4,
      },
    });

    const secondBatches: CanonicalVehicle[][] = [];
    const second = await Effect.runPromise(
      streamUpullitDavieInventoryFromSource(
        {
          startCursor: first.cursor,
          maxPages: 2,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              secondBatches.push(vehicles);
            }),
        },
        source,
      ),
    );
    expect(second).toMatchObject({
      status: "complete",
      pagesProcessed: 1,
      count: 1,
      cursor: {
        page: 4,
        totalPages: 3,
        totalCount: 5,
        recordsProcessed: 5,
      },
    });
    expect(firstBatches.flat()).toHaveLength(4);
    expect(secondBatches.flat()).toHaveLength(1);
    expect(requestedPages).toEqual([1, 2, 3]);
  });

  test("rejects pagination metadata above the catalog safety ceiling", async () => {
    const source = pageSource(() => ({
      vehicles: [providerVehicle(0)],
      totalCount: UPULLIT_DAVIE_MAX_CATALOG_PAGES + 1,
      page: 1,
      pageSize: 1,
      totalPages: UPULLIT_DAVIE_MAX_CATALOG_PAGES + 1,
    }));

    await expect(
      Effect.runPromise(
        streamUpullitDavieInventoryFromSource(
          { onBatch: () => Effect.void },
          source,
        ),
      ),
    ).rejects.toThrow("exceeded the maximum catalog size");
  });

  test("rejects page-size changes across a catalog", async () => {
    const source = pageSource((page) => ({
      vehicles:
        page === 1
          ? [providerVehicle(0), providerVehicle(1)]
          : [providerVehicle(2)],
      totalCount: 3,
      page,
      pageSize: page === 1 ? 2 : 3,
      totalPages: 2,
    }));

    await expect(
      Effect.runPromise(
        streamUpullitDavieInventoryFromSource(
          { onBatch: () => Effect.void },
          source,
        ),
      ),
    ).rejects.toThrow("page size changed during ingestion");
  });

  test("does not mark a catalog healthy after discarding invalid records", async () => {
    const source = pageSource(() => ({
      vehicles: [{ ...providerVehicle(0), vin: "" }],
      totalCount: 1,
      page: 1,
      pageSize: 1,
      totalPages: 1,
    }));

    await expect(
      Effect.runPromise(
        streamUpullitDavieInventoryFromSource(
          { onBatch: () => Effect.void },
          source,
        ),
      ),
    ).rejects.toThrow("discarded 1 invalid record");
  });

  test("checkpoints cleanly between page waves when remaining chunk work drops below UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS", async () => {
    const requestedPages: number[] = [];
    const emittedBatches: CanonicalVehicle[][] = [];
    const source: UpullitDaviePageSource = {
      fetchPage: (page) =>
        Effect.sleep("50 seconds").pipe(
          Effect.map(() => {
            requestedPages.push(page);
            return {
              vehicles: [providerVehicle(page - 1)],
              totalCount: 10,
              page,
              pageSize: 1,
              totalPages: 10,
            };
          }),
        ),
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(
          streamUpullitDavieInventoryFromSource(
            {
              maxPages: 10,
              onBatch: (vehicles) =>
                Effect.sync(() => {
                  emittedBatches.push(vehicles);
                }),
            },
            source,
          ).pipe(
            ProviderChunkClock.deadline({
              duration: PROVIDER_CHUNK_WALL_LIMIT,
              onTimeout: () => new Error("chunk deadline exceeded"),
            }),
          ),
        );
        for (let step = 0; step < 190; step += 1) {
          yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestContext.TestContext)),
    );

    // Page 1 (50 s) + wave [2, 3] (50 s) + wave [4, 5] (50 s) = 150 s elapsed,
    // leaving 30 s < UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS (45 s), so wave [6, 7]
    // is deferred to the next chunk instead of blowing the 180 s limit.
    expect(UPULLIT_DAVIE_PAGE_WORK_BUDGET_MS).toBe(45_000);
    expect(result.status).toBe("paused");
    expect(result.pagesProcessed).toBe(5);
    expect(result.cursor.page).toBe(6);
    expect([...requestedPages].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(emittedBatches.flat()).toHaveLength(5);
  });
});
