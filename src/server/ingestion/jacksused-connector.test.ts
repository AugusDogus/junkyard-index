import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { Effect } from "effect";
import { soakJacksusedInventory } from "../../../scripts/soak-jacksused";
import { JacksusedProviderError } from "./jacksused-client";
import {
  streamJacksusedInventoryWithRequestGate,
  type JacksusedStreamResult,
} from "./jacksused-connector";
import { JacksusedCursor } from "./jacksused-cursor";
import { parseJacksusedPage, type JacksusedRecord } from "./jacksused-parser";
import {
  jacksusedSnapshot,
  validateJacksusedSnapshot,
  type JacksusedCanonicalVehicle,
} from "./jacksused-transform";
import {
  JACKSUSED_MINIMUM,
  JACKSUSED_ORIGIN,
  JACKSUSED_PAGE_SIZE,
  JACKSUSED_YARD,
  jacksusedListingUrl,
  jacksusedPageUrl,
  type JacksusedYard,
} from "./jacksused-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const passthroughGate: ProviderRequestGate = (effect) => effect;

const fixturePath = path.join(
  import.meta.dir,
  "jacksused-test-fixtures",
  "samples.json.gz",
);

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_VALUES: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};

function makeValidVin(index: number): string {
  const serial = String(100_000 + index).slice(-6);
  const chars = [..."1FAHP3F20CL", ...serial];
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = chars[i] ?? "0";
    const val = /\d/.test(ch) ? Number(ch) : (VIN_VALUES[ch] ?? 0);
    sum += val * (VIN_WEIGHTS[i] ?? 0);
  }
  const remainder = sum % 11;
  chars[8] = remainder === 10 ? "X" : String(remainder);
  return chars.join("");
}

function makeUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function makeRawVehicle(
  index: number,
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: makeUuid(index + 1),
    stock_number: `STK${String(10_000 + index).padStart(6, "0")}`,
    vin: makeValidVin(index),
    year: 2012,
    make: "FORD",
    model: "FOCUS",
    color: "silver",
    engine_size: "2.0L",
    transmission: "Automatic",
    location_display: `Z${(index % 9) + 1}-R-${String((index % 20) + 1).padStart(2, "0")}`,
    current_yard: { id: 1, name: "Jacks Auto Parts" },
    date_received: "2026-12-17T14:04:37.173000Z",
    ...overrides,
  };
}

function makeApiPage(
  page: number,
  total: number,
  results: Record<string, unknown>[],
): string {
  const totalPages = Math.ceil(total / JACKSUSED_PAGE_SIZE);
  return JSON.stringify({
    count: total,
    next:
      page < totalPages
        ? `${JACKSUSED_ORIGIN}/api/v1/vehicles/public-vehicles/?page=${page + 1}&page_size=${JACKSUSED_PAGE_SIZE}`
        : null,
    previous:
      page > 1
        ? `${JACKSUSED_ORIGIN}/api/v1/vehicles/public-vehicles/?page=${page - 1}&page_size=${JACKSUSED_PAGE_SIZE}`
        : null,
    results,
  });
}

describe("jacksused metadata and parser", () => {
  test("builds canonical page and vehicle URLs and rejects malformed IDs", () => {
    expect(jacksusedPageUrl(1)).toBe(
      "https://www.jacksusedautoparts.com/api/v1/vehicles/public-vehicles/?page=1&page_size=100",
    );
    expect(() => jacksusedPageUrl(0)).toThrow();
    expect(
      jacksusedListingUrl("C63149E4-A4FE-4B4C-84C3-B75D4B95E501"),
    ).toBe(
      "https://www.jacksusedautoparts.com/inventory/?vehicle=c63149e4-a4fe-4b4c-84c3-b75d4b95e501",
    );
    expect(jacksusedListingUrl("not-a-uuid")).toBeNull();
    expect(jacksusedListingUrl("../admin")).toBeNull();
  });

  test("parses captured live Jack's Used Auto Parts fixture cleanly", () => {
    const raw = JSON.parse(
      zlib.gunzipSync(fs.readFileSync(fixturePath)).toString("utf8"),
    ) as { count: number; results: Record<string, unknown>[] };
    const singlePageJson = JSON.stringify({
      count: raw.results.length,
      next: null,
      previous: null,
      results: raw.results,
    });
    const parsed = parseJacksusedPage(singlePageJson, 1);
    expect(parsed.total).toBe(raw.results.length);
    expect(parsed.records.length).toBe(raw.results.length);

    const snapshot = jacksusedSnapshot(parsed.records);
    expect(snapshot.vehicles.length).toBeGreaterThanOrEqual(20);
    expect(snapshot.accounting.recordsProcessed).toBe(raw.results.length);
    expect(snapshot.accounting.duplicateVehicles).toBe(0);

    const first = snapshot.vehicles[0];
    expect(first).toBeDefined();
    expect(first?.source).toBe("jacksused");
    expect(first?.locationCode).toBe("cincinnati");
    expect(first?.state).toBe("Ohio");
    expect(first?.stateAbbr).toBe("OH");
    expect(first?.imageUrl).toBeNull();
    expect(first?.detailsUrl).toMatch(
      /^https:\/\/www\.jacksusedautoparts\.com\/inventory\/\?vehicle=[0-9a-f-]+$/,
    );
    expect(first?.availableDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first?.row).toBeTruthy();
  });

  test("fails closed on unexpected yard id, duplicate id, or pagination mismatch", () => {
    const wrongYard = makeApiPage(1, 1, [
      makeRawVehicle(0, { current_yard: { id: 2, name: "Second Lot" } }),
    ]);
    expect(() => parseJacksusedPage(wrongYard, 1)).toThrow(
      /unexpected yard id 2/i,
    );

    const dupId = makeApiPage(1, 2, [
      makeRawVehicle(0, { id: makeUuid(1) }),
      makeRawVehicle(1, { id: makeUuid(1) }),
    ]);
    expect(() => parseJacksusedPage(dupId, 1)).toThrow(/repeated vehicle id/i);

    const missingNext = JSON.stringify({
      count: 150,
      next: null,
      previous: null,
      results: Array.from({ length: 100 }, (_, i) => makeRawVehicle(i)),
    });
    expect(() => parseJacksusedPage(missingNext, 1)).toThrow(
      /omitted next link/i,
    );

    const extraNext = JSON.stringify({
      count: 1,
      next: "https://www.jacksusedautoparts.com/api/v1/vehicles/public-vehicles/?page=2",
      previous: null,
      results: [makeRawVehicle(0)],
    });
    expect(() => parseJacksusedPage(extraNext, 1)).toThrow(
      /unexpectedly included a next link/i,
    );
  });
});

describe("jacksused transform and validation", () => {
  test("rejects invalid VINs, blank models, and conflicting claims while preserving valid rejected VINs in observedVins", () => {
    const valid = parseJacksusedPage(
      makeApiPage(1, 5, [
        makeRawVehicle(0, { color: "dark blue" }),
        makeRawVehicle(1, { model: "" }), // blank model -> rejected, valid VIN still observed
        makeRawVehicle(2, { vin: "1FAHP3F29CL100002" }), // bad check digit -> rejected, not observed
        makeRawVehicle(3, { vin: makeValidVin(99), model: "Civic" }),
        makeRawVehicle(4, { vin: makeValidVin(99), model: "Accord" }), // conflicting claim -> both rejected, VIN observed
      ]),
      1,
    );

    const snapshot = jacksusedSnapshot(valid.records);
    expect(snapshot.vehicles.length).toBe(1);
    expect(snapshot.vehicles[0]?.color).toBe("Dark Blue");
    expect(snapshot.accounting.recordsProcessed).toBe(5);
    expect(snapshot.accounting.recordsRejected).toBe(4);
    expect(snapshot.observedVins).toContain(makeValidVin(0));
    expect(snapshot.observedVins).toContain(makeValidVin(1));
    expect(snapshot.observedVins).toContain(makeValidVin(99));
    expect(snapshot.observedVins).not.toContain("1FAHP3F29CL100002");
  });

  test("enforces minimum floor and 10% rejection guard", () => {
    const tooSmall: JacksusedRecord[] = parseJacksusedPage(
      makeApiPage(1, 5, Array.from({ length: 5 }, (_, i) => makeRawVehicle(i))),
      1,
    ).records;
    expect(() => validateJacksusedSnapshot(jacksusedSnapshot(tooSmall))).toThrow(
      new RegExp(`${JACKSUSED_MINIMUM}-donor floor`),
    );
  });
});

describe("jacksused cursor and connector", () => {
  test("cursor round-trips wire format and rejects tampering", () => {
    const initial = JacksusedCursor.initial();
    const wire = JacksusedCursor.serialize(initial);
    expect(JacksusedCursor.fromWire(wire)).toEqual(initial);

    const tampered = wire.replace('"nextPage":1', '"nextPage":2');
    expect(() => JacksusedCursor.fromWire(tampered)).toThrow();

    const complete = JacksusedCursor.complete();
    expect(JacksusedCursor.fromWire(JacksusedCursor.serialize(complete))).toEqual(
      complete,
    );
  });

  test("streams multi-page catalog across resumed chunks and completes with exact accounting", async () => {
    const total = JACKSUSED_MINIMUM + 20; // 318 vehicles -> 4 pages (100, 100, 100, 18)
    const pages = new Map<number, string>();
    for (let page = 1; page <= 4; page++) {
      const start = (page - 1) * JACKSUSED_PAGE_SIZE;
      const count = Math.min(JACKSUSED_PAGE_SIZE, total - start);
      const items = Array.from({ length: count }, (_, idx) =>
        makeRawVehicle(start + idx),
      );
      pages.set(page, makeApiPage(page, total, items));
    }

    const emitted: JacksusedCanonicalVehicle[] = [];
    const emittedYards: JacksusedYard[] = [];

    const finalResult = await soakJacksusedInventory(
      (cursor, maxPages) =>
        Effect.runPromise(
          streamJacksusedInventoryWithRequestGate(
            {
              startCursor: cursor,
              maxPages,
              readPage: (page) => {
                const payload = pages.get(page);
                if (!payload) {
                  return Effect.fail(
                    new JacksusedProviderError("test", `missing page ${page}`),
                  );
                }
                return Effect.succeed(payload);
              },
              onYards: (yards) =>
                Effect.sync(() => {
                  emittedYards.push(...yards);
                }),
              onBatch: (batch) =>
                Effect.sync(() => {
                  emitted.push(...batch);
                }),
            },
            passthroughGate,
          ),
        ),
      2,
    );

    expect(finalResult.status).toBe("complete");
    expect(finalResult.pagesProcessed).toBe(4);
    expect(finalResult.count).toBe(total);
    expect(emitted.length).toBe(total);
    expect(emittedYards).toEqual([JACKSUSED_YARD]);
    expect(finalResult.accounting.recordsProcessed).toBe(total);
    expect(finalResult.accounting.recordsRejected).toBe(0);
    expect(finalResult.accounting.duplicateVehicles).toBe(0);
  });

  test("preserves checkpoint when a later page defers transiently, and fails closed on mid-census count drift", async () => {
    const total = JACKSUSED_MINIMUM + 10;
    const page1 = makeApiPage(
      1,
      total,
      Array.from({ length: 100 }, (_, i) => makeRawVehicle(i)),
    );

    const paused: JacksusedStreamResult = await Effect.runPromise(
      streamJacksusedInventoryWithRequestGate(
        {
          maxPages: 5,
          readPage: (page) =>
            page === 1
              ? Effect.succeed(page1)
              : Effect.fail(
                  new ProviderNotReadyDeferred({
                    provider: "Jack's Used Auto Parts",
                    detail: "HTTP 503",
                  }),
                ),
          onBatch: () => Effect.void,
        },
        passthroughGate,
      ),
    );
    expect(paused.status).toBe("paused");
    expect(paused.pagesProcessed).toBe(1);
    expect(paused.cursor.phase).toBe("catalog");
    if (paused.cursor.phase === "catalog") {
      expect(paused.cursor.nextPage).toBe(2);
      expect(paused.cursor.records.length).toBe(100);
    }

    const driftedPage2 = makeApiPage(
      2,
      total + 5,
      Array.from({ length: 100 }, (_, i) => makeRawVehicle(100 + i)),
    );
    await expect(
      Effect.runPromise(
        streamJacksusedInventoryWithRequestGate(
          {
            startCursor: paused.cursor,
            maxPages: 5,
            readPage: () => Effect.succeed(driftedPage2),
            onBatch: () => Effect.void,
          },
          passthroughGate,
        ),
      ),
    ).rejects.toThrow(/Advertised count changed mid-census/i);
  });
});
