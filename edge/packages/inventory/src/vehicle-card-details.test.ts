import { describe, expect, test } from "bun:test";
import { VehicleCardDetails } from "./vehicle-card-details.ts";

describe("VehicleCardDetails", () => {
  test("splits title and trim and softens all-caps words", () => {
    expect(
      VehicleCardDetails.titleParts({
        year: 2006,
        make: "Chevrolet",
        model: "EQUINOX",
        trim: "LS",
      }),
    ).toEqual({
      base: "2006 Chevrolet Equinox",
      trim: "LS",
      full: "2006 Chevrolet Equinox LS",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2017,
        make: "Acura",
        model: "ILX",
        trim: "Base/Acura Watch Plus",
      }),
    ).toEqual({
      base: "2017 Acura ILX",
      trim: "Base/Acura Watch Plus",
      full: "2017 Acura ILX Base/Acura Watch Plus",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2010,
        make: "Honda",
        model: "Civic",
        trim: "Unknown",
      }),
    ).toEqual({
      base: "2010 Honda Civic",
      trim: null,
      full: "2010 Honda Civic",
    });
  });

  test("drops repeated model prefixes from trims while preserving distinct trims and models", () => {
    expect(
      VehicleCardDetails.titleParts({
        year: 2005,
        make: "Subaru",
        model: "Baja",
        trim: "Baja S",
      }),
    ).toEqual({
      base: "2005 Subaru Baja",
      trim: "S",
      full: "2005 Subaru Baja S",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2005,
        make: "Subaru",
        model: "Baja",
        trim: "Baja",
      }),
    ).toEqual({
      base: "2005 Subaru Baja",
      trim: null,
      full: "2005 Subaru Baja",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2015,
        make: "Ram",
        model: "1500",
        trim: "1500",
      }),
    ).toEqual({
      base: "2015 Ram 1500",
      trim: null,
      full: "2015 Ram 1500",
    });

    // Cases that must stay as they are: Ram 1500 trims/models, non-word-boundary prefixes, Civic Si.
    expect(
      VehicleCardDetails.titleParts({
        year: 2015,
        make: "Ram",
        model: "1500",
        trim: "Laramie",
      }),
    ).toEqual({
      base: "2015 Ram 1500",
      trim: "Laramie",
      full: "2015 Ram 1500 Laramie",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2008,
        make: "Dodge",
        model: "Ram",
        trim: "1500",
      }),
    ).toEqual({
      base: "2008 Dodge Ram",
      trim: "1500",
      full: "2008 Dodge Ram 1500",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2005,
        make: "Ram",
        model: "1500",
        trim: "1500HD",
      }),
    ).toEqual({
      base: "2005 Ram 1500",
      trim: "1500HD",
      full: "2005 Ram 1500 1500HD",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2012,
        make: "Honda",
        model: "Civic",
        trim: "Si",
      }),
    ).toEqual({
      base: "2012 Honda Civic",
      trim: "Si",
      full: "2012 Honda Civic Si",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2012,
        make: "Honda",
        model: "Civic",
        trim: "Civic Si",
      }),
    ).toEqual({
      base: "2012 Honda Civic",
      trim: "Si",
      full: "2012 Honda Civic Si",
    });

    expect(
      VehicleCardDetails.titleParts({
        year: 2010,
        make: "Mazda",
        model: "3",
        trim: "3-Door",
      }),
    ).toEqual({
      base: "2010 Mazda 3",
      trim: "3-Door",
      full: "2010 Mazda 3 3-Door",
    });
  });

  test("deduplicates yard name and city on one line", () => {
    expect(
      VehicleCardDetails.yardPlace({
        name: "Pick Your Part - Victorville",
        city: "Victorville",
        state: "CA",
      }),
    ).toEqual({
      yard: "Pick Your Part Victorville",
      suffix: ", CA",
      full: "Pick Your Part Victorville, CA",
    });

    expect(
      VehicleCardDetails.yardPlace({
        name: "BYOT Auto Parts Port Allen",
        city: "Port Allen",
        state: "LA",
      }),
    ).toEqual({
      yard: "BYOT Auto Parts Port Allen",
      suffix: ", LA",
      full: "BYOT Auto Parts Port Allen, LA",
    });

    expect(
      VehicleCardDetails.yardPlace({
        name: "Norb's Auto Salvage",
        city: "Denmark",
        state: "WI",
      }),
    ).toEqual({
      yard: "Norb's Auto Salvage",
      suffix: ", Denmark, WI",
      full: "Norb's Auto Salvage, Denmark, WI",
    });

    expect(
      VehicleCardDetails.yardPlace({
        name: "U-Pull-It Auto Parts",
        city: "Lincoln",
        state: "NE",
      }),
    ).toEqual({
      yard: "U-Pull-It Auto Parts",
      suffix: ", Lincoln, NE",
      full: "U-Pull-It Auto Parts, Lincoln, NE",
    });

    expect(
      VehicleCardDetails.yardPlace({
        name: "Pull-A-Part Atlanta, GA",
        city: "Atlanta",
        state: "GA",
      }),
    ).toEqual({
      yard: "Pull-A-Part Atlanta, GA",
      suffix: null,
      full: "Pull-A-Part Atlanta, GA",
    });
  });

  test("formats lot position with commas and drops zero rows", () => {
    expect(VehicleCardDetails.position({ section: "Domestic", row: "A 21", space: "5" })).toBe(
      "Section Domestic, Row A 21, Space 5",
    );

    expect(VehicleCardDetails.position({ section: null, row: "00", space: null })).toBe("");
    expect(VehicleCardDetails.position({ section: null, row: "Row 58", space: null })).toBe(
      "Row 58",
    );
  });

  test("normalizes all-caps colors while preserving mixed case", () => {
    expect(VehicleCardDetails.color("GRAY")).toBe("Gray");
    expect(VehicleCardDetails.color("RED")).toBe("Red");
    expect(VehicleCardDetails.color("DARK BLUE")).toBe("Dark blue");
    expect(VehicleCardDetails.color("BLACK/GRAY")).toBe("Black/Gray");
    expect(VehicleCardDetails.color("Silver")).toBe("Silver");
    expect(VehicleCardDetails.color("Unknown")).toBeNull();
  });

  test("shows listed as only when sourceModel adds info beyond the title", () => {
    expect(
      VehicleCardDetails.yardModel({
        title: "2006 Chevrolet Equinox LS",
        sourceModel: "EQUINOX",
      }),
    ).toBeNull();

    expect(
      VehicleCardDetails.yardModel({
        title: "2014 Ford F-150 XLT",
        sourceModel: "F 150",
      }),
    ).toBeNull();

    expect(
      VehicleCardDetails.yardModel({
        title: "2001 Chevrolet S10",
        sourceModel: "S10/S15/SONOMA",
      }),
    ).toBe("listed as S10/S15/SONOMA");

    expect(
      VehicleCardDetails.yardModel({
        title: "2010 BMW 328i",
        sourceModel: "3 SERIES",
      }),
    ).toBe("listed as 3 SERIES");
  });

  test("formats short dates omitting only the current year in UTC", () => {
    expect(VehicleCardDetails.shortDate("2026-12-26", 2026)).toBe("Dec 26");
    expect(VehicleCardDetails.shortDate("2025-11-04", 2026)).toBe("Nov 4, 2025");
    expect(VehicleCardDetails.shortDate(Date.UTC(2026, 11, 18, 12, 0, 0), 2026)).toBe("Dec 18");
  });

  test("uses Available for future yard dates at the yard's day boundary and excludes them from New", () => {
    const victorvilleTz = VehicleCardDetails.yardTimeZone({ state: "CA", lng: -117.2912 });
    expect(victorvilleTz).toBe("America/Los_Angeles");

    // 2026-12-28T07:59:59Z is 2026-12-27 23:59:59 PST in Victorville, CA (still Dec 27 locally).
    const beforeMidnightLocal = Date.UTC(2026, 11, 28, 7, 59, 59);
    // 2026-12-28T08:00:00Z is 2026-12-28 00:00:00 PST in Victorville, CA (now Dec 28 locally).
    const atMidnightLocal = Date.UTC(2026, 11, 28, 8, 0, 0);

    const dec28 = Date.parse("2026-12-28");
    const dec30 = Date.parse("2026-12-30");
    const jan2 = Date.parse("2027-01-02");

    // Before local midnight: Dec 28 is still tomorrow in Victorville -> Available, NOT New.
    expect(
      VehicleCardDetails.yardAddedDate("yard", dec28, {
        now: beforeMidnightLocal,
        timeZone: victorvilleTz,
      }),
    ).toBe("Available Dec 28");
    expect(
      VehicleCardDetails.isNewYardArrival({
        addedBy: "yard",
        addedAt: dec28,
        badgesUntil: beforeMidnightLocal,
        stale: null,
        timeZone: victorvilleTz,
      }),
    ).toBe(false);

    // One second later, at local midnight: Dec 28 is today -> In the yard since Dec 28, and New.
    expect(
      VehicleCardDetails.yardAddedDate("yard", dec28, {
        now: atMidnightLocal,
        timeZone: victorvilleTz,
      }),
    ).toBe("In the yard since Dec 28");
    expect(
      VehicleCardDetails.isNewYardArrival({
        addedBy: "yard",
        addedAt: dec28,
        badgesUntil: atMidnightLocal,
        stale: null,
        timeZone: victorvilleTz,
      }),
    ).toBe(true);

    // Future dates days ahead (including next year) say Available and never get New.
    expect(
      VehicleCardDetails.yardAddedDate("yard", dec30, {
        now: atMidnightLocal,
        timeZone: victorvilleTz,
      }),
    ).toBe("Available Dec 30");
    expect(
      VehicleCardDetails.yardAddedDate("yard", jan2, {
        now: atMidnightLocal,
        timeZone: victorvilleTz,
      }),
    ).toBe("Available Jan 2, 2027");
    expect(
      VehicleCardDetails.isNewYardArrival({
        addedBy: "yard",
        addedAt: jan2,
        badgesUntil: atMidnightLocal,
        stale: null,
        timeZone: victorvilleTz,
      }),
    ).toBe(false);
  });

  test("formats one search date line with missing > stale > available precedence", () => {
    expect(
      VehicleCardDetails.searchDate(
        {
          isMissing: false,
          missingSinceAt: null,
          arrivalDate: { kind: "yard", date: "2026-12-26" },
        },
        2026,
      ),
    ).toEqual({ kind: "available", text: "Available Dec 26" });

    expect(
      VehicleCardDetails.searchDate(
        {
          isMissing: false,
          missingSinceAt: null,
          arrivalDate: { kind: "seen", date: "2025-12-28T00:30:00.000Z" },
        },
        2026,
      ),
    ).toEqual({ kind: "available", text: "Seen Dec 28, 2025" });

    expect(
      VehicleCardDetails.searchDate(
        {
          isMissing: false,
          missingSinceAt: null,
          yardConfirmedAt: Date.UTC(2026, 11, 18, 12, 0, 0),
          arrivalDate: { kind: "yard", date: "2026-12-26" },
        },
        2026,
      ),
    ).toEqual({ kind: "stale", text: "Last checked Dec 18" });

    expect(
      VehicleCardDetails.searchDate(
        {
          isMissing: true,
          missingSinceAt: Math.floor(Date.UTC(2026, 11, 20) / 1000),
          yardConfirmedAt: Date.UTC(2026, 11, 18, 12, 0, 0),
          arrivalDate: { kind: "yard", date: "2026-12-10" },
        },
        2026,
      ),
    ).toEqual({ kind: "missing", text: "Missing since Dec 20" });
  });

  test("maps direct listings to View yard listing, manual search to Search yard site, and preserves other resolver labels", () => {
    expect(
      VehicleCardDetails.destinationLabel({
        kind: "inventory",
        href: "https://example.com/car",
        label: "View inventory",
      }),
    ).toBe("View yard listing");

    expect(
      VehicleCardDetails.destinationLabel({
        kind: "inventory",
        href: "https://example.com/car",
        label: "View vehicle",
      }),
    ).toBe("View yard listing");

    expect(
      VehicleCardDetails.destinationLabel({
        kind: "inventory",
        href: "https://example.com/search",
        label: "View matching inventory",
      }),
    ).toBe("View matching inventory");

    expect(
      VehicleCardDetails.destinationLabel({
        kind: "manual-search",
        href: "https://example.com/inventory",
        label: "Search provider inventory",
        explanation: "Search by VIN.",
      }),
    ).toBe("Search yard site");

    expect(
      VehicleCardDetails.destinationLabel({
        kind: "unavailable",
        explanation: "Call yard.",
      }),
    ).toBe("Provider link unavailable");
  });
});
