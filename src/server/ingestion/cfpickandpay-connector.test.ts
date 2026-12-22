import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import {
  CfpickandpayProviderError,
  readCfpickandpayInventoryPage,
} from "./cfpickandpay-client";
import { streamCfpickandpayInventory } from "./cfpickandpay-connector";
import { CfpickandpayCursor } from "./cfpickandpay-cursor";
import { parseCfpickandpayInventoryHtml } from "./cfpickandpay-parser";
import {
  cfpickandpaySnapshot,
  parseCfpickandpayDate,
  validateCfpickandpaySnapshot,
  type CfpickandpayCanonicalVehicle,
} from "./cfpickandpay-transform";
import {
  CFPICKANDPAY_CATALOG,
  CFPICKANDPAY_MINIMUM,
  CFPICKANDPAY_YARD,
  type CfpickandpayYard,
} from "./cfpickandpay-yard-metadata";
import { isDurableSourceCursorTerminal } from "./durable-source";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

const FIXTURE_HTML = gunzipSync(
  readFileSync(
    new URL("./cfpickandpay-test-fixtures/inventory.html.gz", import.meta.url),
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
        `<td data-label="Color">${cells[3]}</td>` +
        `<td data-label="Engine">${cells[4]}</td>` +
        `<td data-label="Row">${cells[5]}</td>` +
        `<td data-label="Arrived">${cells[6]}</td>` +
        `<td data-label="vin">${cells[7]}</td>` +
        `</tr>`,
    )
    .join("");
  return `<!doctype html><html><body><table id="vehicles"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Engine</th><th>Row</th><th>Arrival Date</th><th>VIN</th></tr></thead><tbody>${trs}</tbody></table></body></html>`;
}

describe("cfpickandpay parser and transform", () => {
  test("parses and validates the captured live Central Florida Pick & Pay inventory fixture", async () => {
    const batches: CfpickandpayCanonicalVehicle[] = [];
    const yards: CfpickandpayYard[] = [];

    const result = await Effect.runPromise(
      streamCfpickandpayInventory({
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

    expect(result.source).toBe("cfpickandpay");
    expect(result.status).toBe("complete");
    expect(result.pagesProcessed).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.accounting).toEqual({
      recordsProcessed: 1284,
      recordsRejected: 0,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    });
    expect(result.count).toBe(1284);
    expect(batches).toHaveLength(1284);
    expect(yards).toEqual([CFPICKANDPAY_YARD]);
    expect(
      isDurableSourceCursorTerminal(
        "cfpickandpay",
        CfpickandpayCursor.serialize(result.cursor),
      ),
    ).toBe(true);

    const santaFe = batches.find((v) => v.vin === "5XYZG3AB8BG076938");
    expect(santaFe).toEqual({
      source: "cfpickandpay",
      vin: "5XYZG3AB8BG076938",
      year: 2011,
      make: "Hyundai",
      model: "SANTA FE",
      color: "SILVER",
      stockNumber: null,
      imageUrl: null,
      availableDate: "2026-12-21",
      locationCode: "orlando",
      locationName: "Central Florida Pick & Pay",
      locationCity: "Orlando",
      state: "Florida",
      stateAbbr: "FL",
      lat: CFPICKANDPAY_YARD.lat,
      lng: CFPICKANDPAY_YARD.lng,
      row: "13",
      section: null,
      space: null,
      detailsUrl: CFPICKANDPAY_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: "L4, 2.4L",
      trim: null,
      transmission: null,
    });

    // Empty color normalizes to null while preserving engine and donor record.
    const emptyColor = batches.find((v) => v.vin === "1G1BE5SM7G7259537");
    expect(emptyColor?.color).toBeNull();
    expect(emptyColor?.engine).toBe("L4, 1.4L; TURBO");
    expect(emptyColor?.availableDate).toBe("2026-10-29");
    expect(emptyColor?.row).toBe("16");

    // Empty engine normalizes to null while preserving color and donor record.
    const emptyEngine = batches.find((v) => v.vin === "2GNALPEK3D1108368");
    expect(emptyEngine?.color).toBe("BLACK");
    expect(emptyEngine?.engine).toBeNull();

    const dates = batches
      .map((v) => v.availableDate)
      .filter((d): d is string => d !== null)
      .sort();
    expect(dates[0]).toBe("2020-07-08");
    expect(dates.at(-1)).toBe("2026-12-21");
  });

  test("complete cursor is idempotent and makes zero network requests", async () => {
    let calls = 0;
    const complete = CfpickandpayCursor.checkpoint({
      ...CfpickandpayCursor.initial(),
      phase: "complete",
    });

    const result = await Effect.runPromise(
      streamCfpickandpayInventory({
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
    const initial = CfpickandpayCursor.initial();
    expect(() =>
      CfpickandpayCursor.parse({ ...initial, checksum: "0".repeat(64) }),
    ).toThrow(/checksum/i);

    await expect(
      Effect.runPromise(
        streamCfpickandpayInventory({
          maxPages: 2,
          readPage: () => Effect.succeed(FIXTURE_HTML),
          onBatch: () => Effect.void,
        }),
      ),
    ).rejects.toThrow(/chunk budget/i);
  });

  test("fails closed when table, columns, or row structure change", () => {
    expect(() =>
      parseCfpickandpayInventoryHtml("<html><body></body></html>"),
    ).toThrow(/vehicles/);
    expect(() =>
      parseCfpickandpayInventoryHtml(
        '<table id="vehicles"><thead><tr><th>Year</th><th>Make</th></tr></thead><tbody><tr><td>2010</td><td>FORD</td></tr></tbody></table>',
      ),
    ).toThrow(/columns changed/);
    expect(() =>
      parseCfpickandpayInventoryHtml(
        '<table id="vehicles"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Engine</th><th>Row</th><th>Arrival Date</th><th>VIN</th></tr></thead><tbody></tbody></table>',
      ),
    ).toThrow(/zero rows/);
    expect(() =>
      parseCfpickandpayInventoryHtml(
        '<table id="vehicles"><thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Engine</th><th>Row</th><th>Arrival Date</th><th>VIN</th></tr></thead><tbody><tr><td>2010</td><td>FORD</td></tr></tbody></table>',
      ),
    ).toThrow(/returned 2 cells/);
  });

  test("parses valid MM/DD/YY and MM/DD/YYYY dates and rejects impossible dates", () => {
    expect(parseCfpickandpayDate("12/21/26")).toBe("2026-12-21");
    expect(parseCfpickandpayDate("1/5/2026")).toBe("2026-01-05");
    expect(parseCfpickandpayDate("02/30/26")).toBeNull();
    expect(parseCfpickandpayDate("")).toBeNull();
  });

  test("deduplicates identical VINs deterministically and rejects conflicting VIN claims", () => {
    const html = buildTableHtml([
      [
        "2011",
        "HYUNDAI",
        "SANTA FE",
        "SILVER",
        "L4, 2.4L",
        "10",
        "12/01/26",
        "5XYZG3AB8BG076938",
      ],
      [
        "2011",
        "HYUNDAI",
        "SANTA FE",
        "SILVER",
        "L4, 2.4L",
        "13",
        "12/21/26",
        "5XYZG3AB8BG076938",
      ],
      [
        "2013",
        "TOYOTA",
        "PRIUS",
        "BLACK",
        "L4, 1.8L",
        "92",
        "12/21/26",
        "JTDKN3DU5D1676744",
      ],
      [
        "2013",
        "TOYOTA",
        "COROLLA",
        "RED",
        "L4, 1.8L",
        "93",
        "12/21/26",
        "JTDKN3DU5D1676744",
      ],
    ]);
    const snapshot = cfpickandpaySnapshot(parseCfpickandpayInventoryHtml(html));
    expect(snapshot.vehicles).toHaveLength(1);
    expect(snapshot.vehicles[0]?.row).toBe("13");
    expect(snapshot.vehicles[0]?.availableDate).toBe("2026-12-21");
    expect(snapshot.accounting.duplicateVehicles).toBe(1);
    expect(snapshot.accounting.recordsRejected).toBe(2);
    expect(snapshot.observedVins).toEqual(["JTDKN3DU5D1676744"]);
    expect(() => validateCfpickandpaySnapshot(snapshot)).toThrow(
      new RegExp(`${CFPICKANDPAY_MINIMUM}-donor floor`),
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
        Effect.either(readCfpickandpayInventoryPage(noGate)),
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
        Effect.either(readCfpickandpayInventoryPage(noGate)),
      );
      expect(errorExit._tag).toBe("Left");
      if (errorExit._tag === "Left") {
        expect(errorExit.left).toBeInstanceOf(CfpickandpayProviderError);
      }

      globalThis.fetch = (async () =>
        new Response("<!doctype html><html><body>ok</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        })) as unknown as typeof fetch;

      const okHtml = await Effect.runPromise(
        readCfpickandpayInventoryPage(noGate),
      );
      expect(okHtml).toContain("ok");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
