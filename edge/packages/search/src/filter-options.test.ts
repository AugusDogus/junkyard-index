import { expect, test } from "bun:test";
import { IngestionSource, sourceDisplayNames } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import { SearchFilterOptions } from "./filter-options.ts";

test("wire options preserve yard names containing commas and identify each supported source", () => {
  const options: SearchFilterOptions = {
    makes: ["HONDA"],
    colors: ["Blue"],
    states: ["CA"],
    yards: ["Pick-n-Pull, Stockton"],
    sources: ["row52", "pyp"],
    drivetrains: ["AWD", "4WD"],
    transmissions: ["Manual", "Automatic"],
    engines: ["Turbo", "V8+"],
    trims: ["GTI", "XLT"],
  };

  expect(Schema.decodeUnknownSync(SearchFilterOptions)(options)).toEqual(options);
  expect(
    Schema.decodeUnknownSync(SearchFilterOptions)({
      makes: ["HONDA"],
      colors: ["Blue"],
      states: ["CA"],
      yards: ["Pick-n-Pull, Stockton"],
      sources: ["row52", "pyp"],
    }),
  ).toEqual({
    makes: ["HONDA"],
    colors: ["Blue"],
    states: ["CA"],
    yards: ["Pick-n-Pull, Stockton"],
    sources: ["row52", "pyp"],
    drivetrains: [],
    transmissions: [],
    engines: [],
    trims: [],
  });
  expect(Schema.is(SearchFilterOptions)({ ...options, sources: ["new-unlisted-id"] })).toBe(false);
  expect(Object.keys(sourceDisplayNames).sort()).toEqual([...IngestionSource.literals].sort());
  expect(sourceDisplayNames.pyp).toBe("LKQ Pick Your Part");
});
