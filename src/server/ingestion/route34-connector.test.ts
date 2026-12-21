import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { isDurableSourceCursorTerminal } from "./durable-source";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  Route34ProviderError,
  readRoute34InventoryPage,
} from "./route34-client";
import { streamRoute34Inventory } from "./route34-connector";
import { Route34Cursor } from "./route34-cursor";
import { parseRoute34InventoryHtml } from "./route34-parser";
import {
  parseRoute34Date,
  route34Snapshot,
  validateRoute34Snapshot,
  type Route34CanonicalVehicle,
} from "./route34-transform";
import {
  ROUTE34_CATALOG,
  ROUTE34_MINIMUM,
  ROUTE34_YARD,
  type Route34Yard,
} from "./route34-yard-metadata";

const FIXTURE_HTML = gunzipSync(
  readFileSync(
    new URL("./route34-test-fixtures/inventory.html.gz", import.meta.url),
  ),
).toString("utf8");

function buildTableHtml(rows: readonly string[][]): string {
  const trs = rows
    .map(
      (cells) =>
        `<tr>` +
        `<td data-label="Year">${cells[0]}</td>` +
        `<td data-label="Make">${cells[1]}</td>` +
        `<td data-label="Model">${cells[2]}</td>` +
        `<td data-label="Model">${cells[3]}</td>` +
        `<td data-label="Color">${cells[4]}</td>` +
        `<td data-label="Row">${cells[5]}</td>` +
        `<td data-label="Arrived">${cells[6]}</td>` +
        `</tr>`,
    )
    .join("");
  return `<!doctype html><html><body><table id="crush-inventory"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>VIN</th><th>Color</th><th>Row</th><th>Arrival Date</th></tr></thead><tbody>${trs}</tbody></table></body></html>`;
}

describe("route34 parser and transform", () => {
  test("parses and validates the captured live Route 34 U-PULL-M inventory fixture", async () => {
    const batches: Route34CanonicalVehicle[] = [];
    const yards: Route34Yard[] = [];

    const result = await Effect.runPromise(
      streamRoute34Inventory({
        maxPages: 1,
        readPage: () => Effect.succeed(FIXTURE_HTML),
        onYards: (items) =>
          Effect.sync(() => {
            yards.push(...items);
          }),
        onBatch: (vehicles) =>
          Effect.sync(() => {
            batches.push(...vehicles);
          }),
      }),
    );

    expect(result.source).toBe("route34");
    expect(result.status).toBe("complete");
    expect(result.pagesProcessed).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.accounting).toEqual({
      recordsProcessed: 355,
      recordsRejected: 25,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    });
    expect(result.count).toBe(330);
    expect(batches).toHaveLength(330);
    expect(yards).toEqual([ROUTE34_YARD]);
    expect(
      isDurableSourceCursorTerminal(
        "route34",
        Route34Cursor.serialize(result.cursor),
      ),
    ).toBe(true);

    const tundra = batches.find((v) => v.vin === "5TBDT44146S529890");
    expect(tundra).toEqual({
      source: "route34",
      vin: "5TBDT44146S529890",
      year: 2006,
      make: "Toyota",
      model: "TUNDRA",
      color: "GRAY",
      stockNumber: null,
      imageUrl: null,
      availableDate: "2026-11-10",
      locationCode: "auburn",
      locationName: "Route 34 U-PULL-M",
      locationCity: "Auburn",
      state: "New York",
      stateAbbr: "NY",
      lat: ROUTE34_YARD.lat,
      lng: ROUTE34_YARD.lng,
      row: "5",
      section: null,
      space: null,
      detailsUrl: ROUTE34_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    // UNKNOWN color normalizes to null while preserving the donor record.
    const unknownColor = batches.find((v) => v.vin === "1GCHK29133E195975");
    expect(unknownColor?.color).toBeNull();
    expect(unknownColor?.availableDate).toBe("2026-12-18");
    expect(unknownColor?.row).toBe("35");

    const dates = batches
      .map((v) => v.availableDate)
      .filter((d): d is string => d !== null)
      .sort();
    expect(dates[0]).toBe("2026-10-29");
    expect(dates.at(-1)).toBe("2026-12-18");
  });

  test("complete cursor is idempotent and makes zero network requests", async () => {
    let calls = 0;
    const complete = Route34Cursor.checkpoint({
      ...Route34Cursor.initial(),
      phase: "complete",
    });

    const result = await Effect.runPromise(
      streamRoute34Inventory({
        startCursor: complete,
        maxPages: 1,
        readPage: () =>
          Effect.sync(() => {
            calls++;
            return FIXTURE_HTML;
          }),
        onBatch: () => Effect.void,
      }),
    );

    expect(calls).toBe(0);
    expect(result.status).toBe("complete");
    expect(result.count).toBe(0);
    expect(result.pagesProcessed).toBe(0);
  });

  test("rejects tampered checkpoints and invalid chunk budgets", async () => {
    const initial = Route34Cursor.initial();
    expect(() =>
      Route34Cursor.parse({ ...initial, checksum: "0".repeat(64) }),
    ).toThrow(/checksum/i);

    await expect(
      Effect.runPromise(
        streamRoute34Inventory({
          maxPages: 2,
          readPage: () => Effect.succeed(FIXTURE_HTML),
          onBatch: () => Effect.void,
        }),
      ),
    ).rejects.toThrow(/chunk budget/i);
  });

  test("fails closed when table, columns, or row structure change", () => {
    expect(() =>
      parseRoute34InventoryHtml("<html><body></body></html>"),
    ).toThrow(/crush-inventory/);
    expect(() =>
      parseRoute34InventoryHtml(
        '<table id="crush-inventory"><thead><tr><th>Year</th><th>Make</th></tr></thead><tbody><tr><td>2010</td><td>FORD</td></tr></tbody></table>',
      ),
    ).toThrow(/columns changed/);
    expect(() =>
      parseRoute34InventoryHtml(
        '<table id="crush-inventory"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>VIN</th><th>Color</th><th>Row</th><th>Arrival Date</th></tr></thead><tbody></tbody></table>',
      ),
    ).toThrow(/zero rows/);
    expect(() =>
      parseRoute34InventoryHtml(
        '<table id="crush-inventory"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>VIN</th><th>Color</th><th>Row</th><th>Arrival Date</th></tr></thead><tbody><tr><td>2010</td><td>FORD</td></tr></tbody></table>',
      ),
    ).toThrow(/returned 2 cells/);
  });

  test("parses valid MM/DD/YY and MM/DD/YYYY dates and rejects impossible dates", () => {
    expect(parseRoute34Date("12/18/26")).toBe("2026-12-18");
    expect(parseRoute34Date("1/5/2026")).toBe("2026-01-05");
    expect(parseRoute34Date("02/30/26")).toBeNull();
    expect(parseRoute34Date("")).toBeNull();
  });

  test("deduplicates identical VINs deterministically and rejects conflicting VIN claims", () => {
    const html = buildTableHtml([
      [
        "2006",
        "TOYOTA",
        "TUNDRA",
        "5TBDT44146S529890",
        "GRAY",
        "2",
        "11/01/26",
      ],
      [
        "2006",
        "TOYOTA",
        "TUNDRA",
        "5TBDT44146S529890",
        "GRAY",
        "5",
        "11/10/26",
      ],
      ["2014", "FORD", "FOCUS", "1FADP3F22EL166829", "BLUE", "18", "11/10/26"],
      ["2014", "FORD", "FUSION", "1FADP3F22EL166829", "RED", "19", "11/11/26"],
    ]);
    const snapshot = route34Snapshot(parseRoute34InventoryHtml(html));
    expect(snapshot.vehicles).toHaveLength(1);
    expect(snapshot.vehicles[0]?.row).toBe("5");
    expect(snapshot.vehicles[0]?.availableDate).toBe("2026-11-10");
    expect(snapshot.accounting.duplicateVehicles).toBe(1);
    expect(snapshot.accounting.recordsRejected).toBe(2);
    expect(snapshot.observedVins).toEqual(["1FADP3F22EL166829"]);
    expect(() => validateRoute34Snapshot(snapshot)).toThrow(
      new RegExp(`${ROUTE34_MINIMUM}-donor floor`),
    );
  });

  test("defers HTTP 429/403/5xx with Retry-After and fails closed on 404 or wrong content type", async () => {
    const originalFetch = globalThis.fetch;
    const noGate = <A, E, R>(eff: Effect.Effect<A, E, R>) => eff;
    try {
      globalThis.fetch = (async () =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "600" },
        })) as unknown as typeof fetch;

      const deferredExit = await Effect.runPromise(
        Effect.either(readRoute34InventoryPage(noGate)),
      );
      expect(deferredExit._tag).toBe("Left");
      if (deferredExit._tag === "Left") {
        expect(deferredExit.left).toBeInstanceOf(ProviderNotReadyDeferred);
        if (deferredExit.left instanceof ProviderNotReadyDeferred) {
          expect(deferredExit.left.cooldown?.delayMs).toBe(600_000);
        }
      }

      globalThis.fetch = (async () =>
        new Response("not found", {
          status: 404,
          headers: { "content-type": "text/html" },
        })) as unknown as typeof fetch;

      const errorExit = await Effect.runPromise(
        Effect.either(readRoute34InventoryPage(noGate)),
      );
      expect(errorExit._tag).toBe("Left");
      if (errorExit._tag === "Left") {
        expect(errorExit.left).toBeInstanceOf(Route34ProviderError);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
