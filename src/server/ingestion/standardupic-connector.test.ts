import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import { VehicleDestination } from "~/lib/vehicle-destination";
import { YardService } from "~/lib/yard-service";
import { resolveYardWebsite } from "~/lib/yard-website";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { StandardupicProviderError } from "./standardupic-client";
import { streamStandardupicInventory } from "./standardupic-connector";
import { StandardupicCursor } from "./standardupic-cursor";
import {
  parseStandardupicCsv,
  parseStandardupicPage,
} from "./standardupic-parser";
import {
  standardupicSnapshot,
  validateStandardupicSnapshot,
} from "./standardupic-transform";
import {
  STANDARDUPIC_CATALOG,
  STANDARDUPIC_MINIMUM,
  STANDARDUPIC_PUBLISHED_CSV_URL,
  STANDARDUPIC_YARD,
  STANDARDUPIC_YARD_URL,
} from "./standardupic-yard-metadata";

const samples = z
  .object({
    page: z.string(),
    csv: z.string(),
  })
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./standardupic-test-fixtures/samples.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );

describe("Standard Auto Wreckers Toronto U-PIC connector", () => {
  test("verifies Toronto U-PIC ownership, extracts the published Google Sheets CSV URL, and parses all columns", () => {
    const { csvUrl } = parseStandardupicPage(samples.page);
    expect(csvUrl).toMatch(
      /^https:\/\/docs\.google\.com\/spreadsheets\/d\/e\/[A-Za-z0-9_-]+\/pub\?.*output=csv$/,
    );

    const records = parseStandardupicCsv(samples.csv);
    expect(records.length).toBeGreaterThan(400);
    expect(records[0]).toEqual({
      stock: "UDMIT03902",
      year: "2011",
      make: "MITSUBISHI",
      model: "LANCER HTBK",
      color: "",
      row: "UPIC WEST 22",
      status: "",
      dateCreated: "09/15/2026",
      lastUpdate: "",
      vin: "JA32X2HU2BU606529",
    });

    // Fail-closed page ownership & sheet extraction checks.
    for (const badPage of [
      samples.page.replaceAll("</html>", ""),
      samples.page.replaceAll("1216 Sewells Rd", "999 Other Rd"),
      samples.page.replaceAll("416-286-8686", "000-000-0000"),
      samples.page.replaceAll("docs.google.com/spreadsheets", "example.com/x"),
    ])
      expect(() => parseStandardupicPage(badPage)).toThrow();

    // Fail-closed CSV checks.
    for (const badCsv of [
      "",
      "Stock #,Year,Make,Model\nA,2020,FORD,FOCUS\n",
      samples.csv.replace("VIN / Part Type", "Serial"),
    ])
      expect(() => parseStandardupicCsv(badCsv)).toThrow();
  });

  test("normalizes single-digit US dates, rejects malformed VINs without guessing, and enforces floor and ratios", () => {
    const records = parseStandardupicCsv(samples.csv);
    const snapshot = standardupicSnapshot(records);
    expect(snapshot.vehicles.length).toBeGreaterThanOrEqual(500);
    expect(snapshot.accounting.recordsRejected).toBeGreaterThanOrEqual(10);
    expect(snapshot.accounting.recordsExcluded).toBe(0);
    expect(snapshot.accounting.duplicateVehicles).toBe(0);
    expect(snapshot.vehicles.every((v) => v.availableDate !== null)).toBe(true);
    expect(snapshot.vehicles.every((v) => v.stateAbbr === "ON")).toBe(true);
    expect(snapshot.vehicles.every((v) => v.state === "Ontario")).toBe(true);
    expect(() => validateStandardupicSnapshot(snapshot)).not.toThrow();

    const sample = records.find((r) => r.vin.length === 17 && r.stock);
    if (!sample) throw new Error("Missing valid sample record");

    // Single-digit month/day dates parse cleanly into ISO YYYY-MM-DD.
    const single = standardupicSnapshot([
      { ...sample, dateCreated: "11/7/2026" },
    ]);
    expect(single.vehicles).toHaveLength(1);
    expect(single.vehicles[0]).toMatchObject({
      source: "standardupic",
      locationCode: "toronto",
      locationName: "Standard Auto Wreckers - Toronto",
      locationCity: "Toronto",
      state: "Ontario",
      stateAbbr: "ON",
      availableDate: "2026-11-07",
      stockNumber: sample.stock,
      row: sample.row,
      imageUrl: null,
      detailsUrl: STANDARDUPIC_CATALOG,
    });

    // Optional fields become null cleanly.
    const optional = standardupicSnapshot([
      { ...sample, stock: "", row: "", color: "", dateCreated: "invalid" },
    ]);
    expect(optional.vehicles[0]).toMatchObject({
      stockNumber: null,
      row: null,
      color: null,
      availableDate: null,
    });

    // Repeated-character VIN rejected.
    expect(
      standardupicSnapshot([{ ...sample, vin: "11111111111111111" }]).accounting
        .recordsRejected,
    ).toBe(1);

    // Conflicting VIN claims rejected and preserved in observedVins.
    expect(
      standardupicSnapshot([sample, { ...sample, model: "DIFFERENT" }]),
    ).toMatchObject({
      vehicles: [],
      accounting: { recordsRejected: 2 },
      observedVins: [sample.vin.toUpperCase()],
    });

    // Duplicate VIN retains newest date deterministically.
    const dup = standardupicSnapshot([
      { ...sample, dateCreated: "09/15/2026", stock: "STK001" },
      { ...sample, dateCreated: "12/09/2026", stock: "STK002" },
    ]);
    expect(dup.vehicles).toHaveLength(1);
    expect(dup.vehicles[0]?.availableDate).toBe("2026-12-09");
    expect(dup.accounting.duplicateVehicles).toBe(1);

    // Floor guard rejects undersized snapshot.
    expect(() => validateStandardupicSnapshot(single)).toThrow("floor");
  });

  test("streams atomic 2-GET census end-to-end, enforces checkpoint integrity, and propagates deferrals", async () => {
    const emittedBatches: number[] = [];
    const emittedYards: string[] = [];
    let requestedCsvUrl = "";

    const result = await Effect.runPromise(
      streamStandardupicInventory({
        readPage: () => Effect.succeed(samples.page),
        readCsv: (url) => {
          requestedCsvUrl = url;
          return Effect.succeed(samples.csv);
        },
        onBatch: (vehicles) =>
          Effect.sync(() => {
            emittedBatches.push(vehicles.length);
          }),
        onYards: (yards) =>
          Effect.sync(() => {
            emittedYards.push(...yards.map((y) => y.code));
          }),
      }),
    );

    expect(result.status).toBe("complete");
    expect(result.cursor.phase).toBe("complete");
    expect(result.pagesProcessed).toBe(2);
    expect(result.count).toBeGreaterThanOrEqual(STANDARDUPIC_MINIMUM);
    expect(emittedBatches).toEqual([result.count]);
    expect(emittedYards).toEqual(["toronto"]);
    expect(requestedCsvUrl).toContain("docs.google.com/spreadsheets");

    // Complete checkpoint round-trips and never hits network again.
    const wire = StandardupicCursor.serialize(result.cursor);
    const restored = StandardupicCursor.fromWire(wire);
    expect(restored).toEqual(result.cursor);

    const replay = await Effect.runPromise(
      streamStandardupicInventory({
        startCursor: restored,
        readPage: () => Effect.dieMessage("No network allowed"),
        readCsv: () => Effect.dieMessage("No network allowed"),
        onBatch: () => Effect.dieMessage("Already complete"),
      }),
    );
    expect(replay.status).toBe("complete");
    expect(replay.pagesProcessed).toBe(0);

    // Tampered checksum & 16 KiB wire guard fail closed.
    expect(() =>
      StandardupicCursor.fromWire(wire.replace('"complete"', '"pending"')),
    ).toThrow();
    expect(() =>
      StandardupicCursor.fromWire(" ".repeat(16 * 1024 + 1)),
    ).toThrow("16 KiB");

    // Page deferral (e.g. geo-blocked container POP) falls back to the verified published CSV URL.
    let fallbackCsvUrl = "";
    const fallbackResult = await Effect.runPromise(
      streamStandardupicInventory({
        readPage: () =>
          Effect.fail(
            new ProviderNotReadyDeferred({
              provider: "Standard Auto Wreckers",
              detail: "HTTP 403",
            }),
          ),
        readCsv: (url) => {
          fallbackCsvUrl = url;
          return Effect.succeed(samples.csv);
        },
        onBatch: () => Effect.void,
      }),
    );
    expect(fallbackResult.status).toBe("complete");
    expect(fallbackResult.pagesProcessed).toBe(1);
    expect(fallbackResult.count).toBeGreaterThanOrEqual(STANDARDUPIC_MINIMUM);
    expect(fallbackResult.warnings).toHaveLength(1);
    expect(fallbackCsvUrl).toBe(STANDARDUPIC_PUBLISHED_CSV_URL);

    // CSV deferral propagates cleanly without emitting.
    const deferred = await Effect.runPromise(
      streamStandardupicInventory({
        readPage: () => Effect.succeed(samples.page),
        readCsv: () =>
          Effect.fail(
            new ProviderNotReadyDeferred({
              provider: "Standard Auto Wreckers",
              detail: "HTTP 503",
            }),
          ),
        onBatch: () => Effect.dieMessage("Should not emit"),
      }).pipe(Effect.either),
    );
    expect(deferred._tag).toBe("Left");
    if (deferred._tag === "Left") {
      expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    }

    // Provider error fails cleanly without emitting.
    const failed = await Effect.runPromise(
      streamStandardupicInventory({
        readPage: () =>
          Effect.fail(new StandardupicProviderError("offline", "boom")),
        onBatch: () => Effect.dieMessage("Should not emit"),
      }).pipe(Effect.either),
    );
    expect(failed._tag).toBe("Left");
  });

  test("resolves manual-search destination, self-service classification, and Toronto U-PIC website", () => {
    expect(
      VehicleDestination.resolve({
        source: "standardupic",
        detailsUrl: STANDARDUPIC_CATALOG,
      }),
    ).toEqual({
      kind: "manual-search",
      href: STANDARDUPIC_CATALOG,
      label: "Search provider inventory",
      explanation:
        "Search the Toronto U-PIC inventory table by VIN, stock number, or year/make/model, then match the yard row.",
    });
    expect(YardService.resolve("standardupic", STANDARDUPIC_YARD.code)).toEqual(
      {
        kind: "self_service",
      },
    );
    expect(resolveYardWebsite(STANDARDUPIC_YARD)).toEqual({
      kind: "yard",
      href: STANDARDUPIC_YARD_URL,
    });
  });
});
