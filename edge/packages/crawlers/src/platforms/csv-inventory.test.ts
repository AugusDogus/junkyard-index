import { describe, expect, test } from "bun:test";
import {
  isUsableFieldText,
  parseCsvObjects,
  parseCsvRows,
  parseIsoCalendarDate,
  parseIsoTimestampDateOnly,
  parseUsSlashDateIsoDay,
  parseValidVehicleYear,
} from "./csv-inventory.ts";

describe("csv-inventory helpers", () => {
  test("parses RFC-4180 CSV with BOM, quoted commas, doubled quotes, and CRLF", () => {
    const csv = '\uFEFFYear,Make,Model,Notes\r\n2018,"Ford","F-150, XLT","Line ""A"""\r\n';

    const objs = parseCsvObjects(csv, {
      requiredHeaders: ["Year", "Make", "Model"],
      optionalHeaders: ["Notes"],
      requireTrailingNewline: true,
    });

    expect(objs).toEqual([{ Year: "2018", Make: "Ford", Model: "F-150, XLT", Notes: 'Line "A"' }]);
  });

  test("fails closed on missing trailing newline, ragged rows, or missing/duplicate headers", () => {
    expect(() => parseCsvRows("A,B\n1,2", { requireTrailingNewline: true })).toThrow(
      /terminating newline/iu,
    );

    expect(() => parseCsvRows("A,B\n1,2,3\n")).toThrow(/columns/iu);

    expect(() =>
      parseCsvObjects("A,A\n1,2\n", { requiredHeaders: ["A"], requireUniqueHeaders: true }),
    ).toThrow(/exactly one/iu);

    expect(() => parseCsvObjects("A,B\n1,2\n", { requiredHeaders: ["A", "C"] })).toThrow(/C/u);
  });

  test("parses calendar, timestamp, and US slash dates plus field/year checks", () => {
    expect(parseIsoCalendarDate("2026-12-29")).toBe("2026-12-29T00:00:00.000Z");
    expect(parseIsoCalendarDate("2026-02-30")).toBeNull();
    expect(parseIsoTimestampDateOnly("2026-12-29T14:22:01")).toBe("2026-12-29T00:00:00.000Z");
    expect(parseUsSlashDateIsoDay("12/29/2026")).toBe("2026-12-29");
    expect(parseUsSlashDateIsoDay("2/30/2026")).toBeNull();
    expect(parseValidVehicleYear("2015")).toBe(2015);
    expect(parseValidVehicleYear("1800")).toBeNull();
    expect(isUsableFieldText("Civic")).toBe(true);
    expect(isUsableFieldText("N/A")).toBe(false);
  });
});
