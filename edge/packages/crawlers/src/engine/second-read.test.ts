import { describe, expect, test } from "bun:test";
import type { CensusVehicle } from "./public.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";

function makeVehicle(vin: string, overrides?: Partial<CensusVehicle>): CensusVehicle {
  return {
    source: "hollanderstores",
    vin,
    year: 2019,
    make: "FORD",
    model: "F-150",
    color: "WHITE",
    stockNumber: `STK-${vin.slice(-4)}`,
    imageUrl: `https://cdn.example.test/signed/${vin}?sig=opening`,
    availableDate: "2026-12-20",
    locationCode: "strickerauto",
    locationName: "Stricker Auto Parts",
    locationCity: "Batavia",
    state: "Ohio",
    stateAbbr: "OH",
    lat: 39.077,
    lng: -84.176,
    section: "NORTH",
    row: "04",
    space: "12",
    detailsUrl: `https://example.test/item?id=1&vin=${vin}`,
    partsUrl: null,
    pricesUrl: null,
    engine: "5.0L V8",
    trim: "XLT",
    transmission: "Automatic",
    ...overrides,
  };
}

describe("SecondRead derived strategy & comparator", () => {
  test("derives None for a single complete response with verified claimed total (e.g. strickerauto)", () => {
    const mode = SecondRead.deriveMode(
      { kind: "single-response", verifiesCompleteTotal: true },
      { listingPageCount: 1, observedCount: 18_500, claimedTotal: 18_500, truncated: false },
    );

    expect(SecondReadMode.$is("None")(mode)).toBe(true);
  });

  test("derives FullYard when a single-response site fails to verify its claimed total or spans pages", () => {
    const mismatch = SecondRead.deriveMode(
      { kind: "single-response", verifiesCompleteTotal: true },
      { listingPageCount: 1, observedCount: 18_400, claimedTotal: 18_500, truncated: false },
    );

    const multiPage = SecondRead.deriveMode(
      { kind: "single-response", verifiesCompleteTotal: true },
      { listingPageCount: 2, observedCount: 500, claimedTotal: 500, truncated: false },
    );

    expect(SecondReadMode.$is("FullYard")(mismatch)).toBe(true);
    expect(SecondReadMode.$is("FullYard")(multiPage)).toBe(true);
  });

  test("derives Bookends and FullYard for paged lists, and None with written reason for 20k+ APIs", () => {
    const bookends = SecondRead.deriveMode(
      { kind: "paged-list", closingScope: "bookends" },
      { listingPageCount: 12, observedCount: 600, claimedTotal: 600, truncated: false },
    );

    const fullYard = SecondRead.deriveMode(
      { kind: "paged-list", closingScope: "full-yard" },
      { listingPageCount: 4, observedCount: 200, claimedTotal: 200, truncated: false },
    );

    const dynamicApi = SecondRead.deriveMode(
      {
        kind: "none",
        reason: "20k+ dynamic OData API (row52) cannot be double-read consistently.",
      },
      { listingPageCount: 400, observedCount: 45_000, claimedTotal: 45_000, truncated: false },
    );

    expect(SecondReadMode.$is("Bookends")(bookends)).toBe(true);
    expect(SecondReadMode.$is("FullYard")(fullYard)).toBe(true);
    expect(SecondReadMode.$is("None")(dynamicApi)).toBe(true);
  });

  test("ignores row order, internal IDs, and signed photo URLs", () => {
    const opening = [
      makeVehicle("1FTFW1E50KFA00001", {
        imageUrl: "https://cdn.example.test/a.jpg?sig=open1",
        detailsUrl: "https://example.test/id/101",
      }),
      makeVehicle("1FTFW1E50KFA00002", {
        imageUrl: "https://cdn.example.test/b.jpg?sig=open2",
        detailsUrl: "https://example.test/id/102",
      }),
    ];

    const closing = [
      makeVehicle("1FTFW1E50KFA00002", {
        imageUrl: "https://cdn.example.test/b.jpg?sig=close2",
        detailsUrl: "https://example.test/id/999",
      }),
      makeVehicle("1FTFW1E50KFA00001", {
        imageUrl: "https://cdn.example.test/a.jpg?sig=close1",
        detailsUrl: "https://example.test/id/888",
      }),
    ];

    const result = SecondRead.compare(
      opening.map((v) => toComparableVehicleView(v)),
      closing.map((v) => toComparableVehicleView(v)),
    );

    expect(SecondReadComparisonResult.$is("Passed")(result)).toBe(true);

    if (SecondReadComparisonResult.$is("Passed")(result)) {
      expect(result.removed).toBe(0);
      expect(result.added).toBe(0);
      expect(result.changed).toBe(0);
    }
  });

  test("counts 1 car changing rows as turnover within tolerance and keeps the closing value", () => {
    const openingVehicles = [
      makeVehicle("1FTFW1E50KFA00001", { row: "04" }),
      makeVehicle("1FTFW1E50KFA00002", { row: "05" }),
      makeVehicle("1FTFW1E50KFA00003", { row: "06" }),
      makeVehicle("1FTFW1E50KFA00004", { row: "07" }),
    ];

    const closingVehicles = [
      makeVehicle("1FTFW1E50KFA00001", { row: "09" }),
      makeVehicle("1FTFW1E50KFA00002", { row: "05" }),
      makeVehicle("1FTFW1E50KFA00003", { row: "06" }),
      makeVehicle("1FTFW1E50KFA00004", { row: "07" }),
    ];

    const result = SecondRead.compare(
      openingVehicles.map((v) => toComparableVehicleView(v)),
      closingVehicles.map((v) => toComparableVehicleView(v)),
    );

    expect(SecondReadComparisonResult.$is("Passed")(result)).toBe(true);

    if (SecondReadComparisonResult.$is("Passed")(result)) {
      expect(result.changed).toBe(1);
      expect(result.tolerance).toBe(3);

      const merged = SecondRead.applyClosingValues(
        openingVehicles.map((v) => ({ identityKey: v.vin, vehicle: v })),
        closingVehicles.map((v) => ({ identityKey: v.vin, vehicle: v })),
        result.closingOverrides,
      );

      expect(merged[0]?.vehicle.row).toBe("09");
      expect(merged[1]?.vehicle.row).toBe("05");
    }
  });

  test("flags Drifted when added + removed + changed exceeds max(3, floor(opening * 0.01))", () => {
    const opening = Array.from({ length: 10 }, (_, idx) =>
      makeVehicle(`1FTFW1E50KFA000${String(idx).padStart(2, "0")}`, { row: "01" }),
    );

    // 2 removed + 1 added + 1 changed = 4 > tolerance 3
    const closing = [
      makeVehicle("1FTFW1E50KFA00000", { row: "99" }),
      ...opening.slice(1, 8),
      makeVehicle("1FTFW1E50KFA00099", { row: "01" }),
    ];

    const result = SecondRead.compare(
      opening.map((v) => toComparableVehicleView(v)),
      closing.map((v) => toComparableVehicleView(v)),
    );

    expect(SecondReadComparisonResult.$is("Drifted")(result)).toBe(true);

    if (SecondReadComparisonResult.$is("Drifted")(result)) {
      expect(result.removedKeys).toHaveLength(2);
      expect(result.addedKeys).toHaveLength(1);
      expect(result.changedKeys).toHaveLength(1);
      expect(result.tolerance).toBe(3);
    }
  });
});
