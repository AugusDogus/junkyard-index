import { expect, test } from "bun:test";
import { Schema } from "effect";
import { PublishedVehicle, VinDecode } from "./published-vehicle.ts";

const row = {
  vin: "1FTPW14506KD19655",
  year: 2006,
  make: "FORD",
  model: "TFORD150",
  trim: " King Ranch ",
  source: "pyp",
  locationName: "WEST YARD",
  locationCity: "City",
  engine: " 5 l ",
  detailsUrl: null,
};

const ford = { make: "Ford", model: "F-150", year: 2006, trim: "XLT" };
const key = "v2:1FTPW1456K:2006";
const decodes = new Map([[key, ford]]);

test("VIN patterns share serials but distinguish plant, year and low-volume manufacturer", () => {
  expect(PublishedVehicle.pattern(" 1ftpw14596k123456 ", 2006)).toBe(key);
  expect(PublishedVehicle.pattern("1FTPW14596L123456", 2006)).toBe("v2:1FTPW1456L:2006");
  expect(PublishedVehicle.pattern(row.vin, 2036)).toBe("v2:1FTPW1456K:2036");
  expect(PublishedVehicle.pattern("1F9PW14596K123456", 2006)).toBe("v2:1F9PW1456K123:2006");

  for (const [vin, year] of [
    ["ABC123", 1975],
    [row.vin, 2007],
    ["1FTPW14I96K123456", 2006],
    [row.vin, 1980],
    [row.vin, 2006.5],
  ] as const) {
    expect(PublishedVehicle.pattern(vin, year)).toBeNull();
  }
});

test("schema 12 publishes decoded names and prefers the yard trim while keeping its original labels", () => {
  const context = { indexVersion: 12, storedSourceMake: null, decodes };
  expect(PublishedVehicle.resolve(row, context)).toEqual({
    make: "Ford",
    model: "F-150",
    sourceMake: "FORD",
    sourceModel: "TFORD150",
    trim: "King Ranch",
    engine: "5.0L",
    locationName: "LKQ Pick Your Part - West Yard",
  });
  expect(PublishedVehicle.resolve({ ...row, trim: " " }, context).trim).toBe("XLT");
});

test("older schema versions apply decoded identities only to previously backfilled rows", () => {
  const context = { indexVersion: 11, storedSourceMake: null, decodes };
  expect(PublishedVehicle.resolve(row, context)).toMatchObject({
    model: "TFORD150",
    sourceMake: null,
    sourceModel: null,
    trim: " King Ranch ",
  });
  expect(PublishedVehicle.resolve(row, { ...context, storedSourceMake: "FORD" })).toMatchObject({
    model: "F-150",
    sourceMake: "FORD",
    sourceModel: "TFORD150",
  });

  const conflictingLabels = {
    ...row,
    make: "Mercury",
    model: "Grand Marquis",
    sourceMake: "FORD",
    sourceModel: "TFORD150",
  };

  expect(PublishedVehicle.resolve(conflictingLabels, context)).toMatchObject({
    make: "Mercury",
    model: "Grand Marquis",
    sourceMake: "FORD",
    sourceModel: "TFORD150",
  });
});

test("missing, negative and wrong-year cache entries normalize from source labels", () => {
  const relabeled = { ...row, make: "Ford", model: "F-150", sourceModel: "Ford TFORD150" };

  for (const cache of [
    new Map<string, typeof ford>(),
    new Map([[key, null]]),
    new Map([[key, { ...ford, year: 2005 }]]),
  ]) {
    expect(
      PublishedVehicle.resolve(relabeled, {
        indexVersion: 12,
        decodes: cache,
        storedSourceMake: null,
      }),
    ).toMatchObject({
      make: "Ford",
      model: "TFORD150",
      sourceMake: "Ford",
      sourceModel: "Ford TFORD150",
      trim: " King Ranch ",
    });
  }
});

test.each([
  ["Scion", "tC SCION", { make: "Toyota", model: "Scion tC" }, "Scion", "tC"],
  [
    "Chevrolet",
    "EXPRESS35",
    { make: "Chevrolet", model: "Express", series: "4500 Cutaway" },
    "Chevrolet",
    "Express 4500 Cutaway",
  ],
  [
    "GMC",
    "K1500",
    { make: "GMC", model: "GMT-400", series: "1/2 Ton Nominal", driveType: "4x4" },
    "GMC",
    "K1500",
  ],
  [
    "Ford",
    "F250SD",
    { make: "Ford", model: "F-250", series2: "Super Duty - Single Rear Wheel" },
    "Ford",
    "F-250 Super Duty",
  ],
  [
    "Honda",
    "Civic",
    { make: "Honda", model: "Civic", electrificationLevel: "Strong HEV" },
    "Honda",
    "Civic Hybrid",
  ],
  ["Saturn", "Ion", { make: "Chevrolet", model: "Impala" }, "Chevrolet", "Impala"],
] as const)(
  "resolves buyer-facing model for yard labels %s %s",
  (make, model, decoded, expectedMake, expectedModel) => {
    const cache = new Map([[key, { ...decoded, year: row.year, trim: null }]]);
    expect(
      PublishedVehicle.resolve(
        { ...row, make, model },
        { indexVersion: 12, storedSourceMake: null, decodes: cache },
      ),
    ).toMatchObject({
      make: expectedMake,
      model: expectedModel,
      sourceMake: make,
      sourceModel: model,
    });
  },
);

test("cache decoding accepts legacy absent series and rejects malformed identity fields", () => {
  expect(Schema.is(VinDecode)(ford)).toBe(true);
  expect(Schema.is(VinDecode)({ ...ford, series: null, driveType: "4x4" })).toBe(true);
  expect(Schema.is(VinDecode)({ ...ford, year: "2006" })).toBe(false);
  expect(Schema.is(VinDecode)({ ...ford, series2: ["Super Duty"] })).toBe(false);
});

test("a scoped winner retains its prior decoded identity on a cache miss", () => {
  const previous = {
    source: row.source,
    year: row.year,
    make: "Ford",
    model: "F-150",
    source_make: row.make,
    source_model: row.model,
    trim: "XLT",
  };

  const empty = new Map<string, typeof ford>();

  const context = {
    indexVersion: 12,
    storedSourceMake: previous.source_make,
    decodes: empty,
    previous,
  };

  expect(PublishedVehicle.resolve({ ...row, trim: null }, context)).toMatchObject({
    model: "F-150",
    trim: "XLT",
    sourceModel: "TFORD150",
  });
  expect(PublishedVehicle.resolve(row, context).trim).toBe(row.trim);
  expect(
    PublishedVehicle.resolve({ ...row, source: "vinplus", trim: null }, context),
  ).toMatchObject({
    model: "TFORD150",
    trim: null,
  });
  expect(PublishedVehicle.resolve({ ...row, model: "Ranger", trim: null }, context)).toMatchObject({
    model: "Ranger",
    trim: null,
  });
});
