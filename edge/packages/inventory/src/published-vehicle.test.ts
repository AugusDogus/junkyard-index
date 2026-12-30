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
    transmission: null,
    driveType: null,
    locationName: "LKQ Pick Your Part - West Yard",
  });
  expect(PublishedVehicle.resolve({ ...row, trim: " " }, context).trim).toBe("XLT");

  const rich = new Map([
    [
      key,
      {
        ...ford,
        driveType: "4WD/4-Wheel Drive/4x4",
        displacementL: "5.4",
        engineCylinders: 8,
        engineConfiguration: "V-Shaped",
        fuelType: "Gasoline",
        transmissionStyle: "Manual/Standard",
        transmissionSpeeds: 5,
      },
    ],
  ]);

  expect(
    PublishedVehicle.resolve(
      { ...row, engine: null, transmission: null },
      { indexVersion: 12, storedSourceMake: null, decodes: rich },
    ),
  ).toMatchObject({
    engine: "5.4L V8",
    transmission: "5-Speed Manual",
    driveType: "4WD",
  });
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

test.each([
  // Exact bounty defect VINs: 1998 Lincoln Mark VIII ("Mark" and "MARK SERIES")
  [
    "1LNFM91V7WY634229",
    1998,
    "Lincoln",
    "Mark",
    { make: "Lincoln", model: "Mark", series: "VIII", trim: "Base" },
    "Mark VIII",
  ],
  [
    "1LNFM91V6WY677279",
    1998,
    "Lincoln",
    "MARK SERIES",
    { make: "Lincoln", model: "Mark", series: "VIII", trim: "Base" },
    "Mark VIII",
  ],
  [
    "1LNFM92VXWY625748",
    1998,
    "Lincoln",
    "MARK VIII",
    { make: "Lincoln", model: "Mark", series: "VIII", trim: "LSC" },
    "Mark VIII",
  ],
  // 1997 vPIC encodes VIII in trim; 1993-1995 and 1988-1992 omit both series and trim generation
  [
    "1LNLM91V0VY680437",
    1997,
    "Lincoln",
    "Mark",
    { make: "Lincoln", model: "Mark", series: null, trim: "VIII" },
    "Mark VIII",
  ],
  [
    "1LNLM91V6PY778312",
    1993,
    "Lincoln",
    "MARK SERIES",
    { make: "Lincoln", model: "Mark", series: null, trim: "Base" },
    "Mark VIII",
  ],
  [
    "1LNBM93E1JY700001",
    1988,
    "Lincoln",
    "LINCOLN MARK SERIES",
    { make: "Lincoln", model: "Mark", series: null, trim: "LSC" },
    "Mark VII",
  ],
  [
    "1MRBP96F1BY600001",
    1981,
    "Lincoln",
    "Mark",
    { make: "Lincoln", model: "Mark", series: null, trim: null },
    "Mark VI",
  ],
  // Dodge Ram family (bare Ram, Ram Pickup, chassis-prefixed series, Ram Van/Wagon/Chassis Cab)
  [
    "1D7HA16K22J100001",
    2002,
    "Dodge",
    "Ram",
    { make: "Dodge", model: "Ram", series: "1500", trim: null },
    "Ram 1500",
  ],
  [
    "1D7HA18N64S100001",
    2004,
    "Dodge",
    "RAM PICKUP",
    { make: "Dodge", model: "Ram", series: "DR (1500)", trim: null },
    "Ram 1500",
  ],
  [
    "3D7KA28D73G100001",
    2003,
    "Dodge",
    "Ram",
    { make: "Dodge", model: "Ram", series: "DJ (2500)", trim: null },
    "Ram 2500",
  ],
  [
    "3B6MC3661XM100001",
    1999,
    "Dodge",
    "3500 PICKUP",
    { make: "Dodge", model: "Ram", series: "3500W", trim: null },
    "Ram 3500",
  ],
  [
    "2B7HB21Y4WK100001",
    1998,
    "Dodge",
    "RAM VAN",
    { make: "Dodge", model: "Ram Van", series: "1500", trim: null },
    "Ram Van 1500",
  ],
  [
    "2B7HB21X6RK100001",
    1994,
    "Dodge",
    "Ram Van",
    { make: "Dodge", model: "Ram Van", series: "B250", trim: null },
    "Ram Van B250",
  ],
  [
    "3D6WD78A88G100001",
    2008,
    "Dodge",
    "DODGE 3500 PICKUP",
    { make: "Dodge", model: "Ram Chassis Cab", series: "DR (3500)", trim: null },
    "Ram Chassis Cab 3500",
  ],
  // GM qualified series strings (Cargo, Passenger, Cutaway, Luxury, Denali) + Savana aliases
  [
    "1GCWGFCA2D1100001",
    2013,
    "Chevrolet",
    "Express",
    { make: "Chevrolet", model: "Express", series: "2500 Cargo", trim: null },
    "Express 2500",
  ],
  [
    "1GB3G2CG7D1100001",
    2013,
    "Chevrolet",
    "Express",
    { make: "Chevrolet", model: "Express", series: "3500 Cutaway", trim: null },
    "Express 3500",
  ],
  [
    "1GTW7FCA2C1100001",
    2012,
    "GMC",
    "SAVANA25",
    { make: "GMC", model: "Savana", series: "2500 Cargo", trim: null },
    "Savana 2500",
  ],
  [
    "1GKFK66U43J100001",
    2003,
    "GMC",
    "Yukon XL",
    { make: "GMC", model: "Yukon XL", series: "Denali 1500 (1/2 Ton)", trim: "Luxury" },
    "Yukon XL 1500",
  ],
  [
    "2GTEK69U311100001",
    2001,
    "GMC",
    "Sierra",
    { make: "GMC", model: "Sierra", series: "1500 (1/2 Ton) Luxury", trim: null },
    "Sierra 1500",
  ],
  // Ford Transit series and F-450/F-550 Super Duty in trim
  [
    "1FTYE1YG5LKA53913",
    2020,
    "Ford",
    "Transit Van",
    { make: "Ford", model: "Transit", series: "150", trim: "Low Roof" },
    "Transit 150",
  ],
  [
    "1FTYR2CM1HKA10001",
    2017,
    "Ford",
    "TRANSIT25",
    { make: "Ford", model: "Transit", series: "250", trim: null },
    "Transit 250",
  ],
  [
    "1FTBW3XM7HKA10001",
    2017,
    "Ford",
    "Transit",
    { make: "Ford", model: "Transit", series: "350 HD", trim: null },
    "Transit 350 HD",
  ],
  [
    "1FDAF56P95EA10001",
    2005,
    "Ford",
    "F550SD Pickup",
    { make: "Ford", model: "F-550", series: null, trim: "Super Duty - Dual Rear Wheel" },
    "F-550 Super Duty",
  ],
  // Freightliner Columbia/M2 and garbled-suffix / boundary edge cases
  [
    "1FUJA6CK46LV10001",
    2006,
    "Freightliner",
    "Columbia",
    { make: "Freightliner", model: "Columbia", series: "120", trim: null },
    "Columbia 120",
  ],
  [
    "1FVACWDT29HA10001",
    2009,
    "Freightliner",
    "M2",
    { make: "Freightliner", model: "M2", series: "106 Medium Duty", trim: null },
    "M2 106",
  ],
  [
    "1FVACWCS76HW21911",
    2006,
    "Freightliner",
    "M2 100",
    { make: "Freightliner", model: "M2", series: "106 Medium Duty", trim: null },
    "M2 106",
  ],
  [
    "1GKFK66U72J148374",
    2002,
    "GMC",
    "YUKONXL15",
    { make: "GMC", model: "Yukon XL", series: "1500 (1/2 Ton) Luxury", trim: null },
    "Yukon XL 1500",
  ],
  [
    "2GTEK69U611209838",
    2001,
    "GMC",
    "SIERRA150",
    { make: "GMC", model: "Sierra", series: "1500 (1/2 Ton) Luxury", trim: null },
    "Sierra 1500",
  ],
  // Synthetic boundary and bare-numeric leftover guards
  [
    "1D7HA16K22J100002",
    2002,
    "Dodge",
    "RAMCHARGER",
    { make: "Dodge", model: "Ram", series: "1500", trim: null },
    "Ram 1500",
  ],
  [
    "1D7HA16K22J100003",
    2002,
    "Dodge",
    "RAM 50",
    { make: "Dodge", model: "Ram", series: "1500", trim: null },
    "Ram 1500",
  ],
  [
    "1FTYE1YG5LKA53914",
    2020,
    "Ford",
    "TRANSIT CONNECT",
    { make: "Ford", model: "Transit", series: "150", trim: null },
    "Transit 150",
  ],
  [
    "2B7HB21X6RK100002",
    1994,
    "Dodge",
    "RAM VAN 250",
    { make: "Dodge", model: "Ram Van", series: "B250", trim: null },
    "Ram Van B250",
  ],
] as const)(
  "settles shortened/family yard models from VIN decode while preserving sourceModel: %s %i %s %s -> %s",
  (vin, year, make, sourceModel, decoded, expectedModel) => {
    const pattern = PublishedVehicle.pattern(vin, year);
    expect(pattern).not.toBeNull();
    const cache = new Map([[pattern ?? "", { ...decoded, year }]]);

    const resolved = PublishedVehicle.resolve(
      { ...row, vin, year, make, model: sourceModel },
      { indexVersion: 12, storedSourceMake: null, decodes: cache },
    );

    expect(resolved.model).toBe(expectedModel);
    expect(resolved.sourceModel).toBe(sourceModel);

    // Settled model names are idempotent when re-resolved as sourceModel.
    const rerun = PublishedVehicle.resolve(
      { ...row, vin, year, make: resolved.make, model: resolved.model },
      { indexVersion: 12, storedSourceMake: resolved.make, decodes: cache },
    );

    expect(rerun.model).toBe(expectedModel);
  },
);

test("ambiguous or excluded VIN series/trims fail closed without mis-decoding", () => {
  const cases = [
    // Ambiguous/unfamiliar GM series
    [
      "1GCWGFCA2D1100001",
      2013,
      "Chevrolet",
      "Express",
      { make: "Chevrolet", model: "Express", series: "1500/2500 Cargo", trim: null },
      "Express",
    ],
    [
      "1GCWGFCA2D1100001",
      2013,
      "Chevrolet",
      "Express",
      { make: "Chevrolet", model: "Express", series: "Cargo", trim: null },
      "Express",
    ],
    // Excluded Lexus trim (vPIC mis-labels e.g. 2004 ES330 as trim "300")
    [
      "JTHBA30G845007774",
      2004,
      "Lexus",
      "ES",
      { make: "Lexus", model: "ES", series: "MCV31L", trim: "300" },
      "ES",
    ],
    // Excluded Mercedes-Benz *-Class (preserves canonical /cars/mercedes-benz/e-class slugs)
    [
      "WDBUF56X28B100001",
      2008,
      "Mercedes-Benz",
      "E-CLASS",
      { make: "Mercedes-Benz", model: "E-Class", series: null, trim: "E350" },
      "E-Class",
    ],
    // Excluded Mazda B-Series: keep "B-Series" searchable even when the yard wrote B2200
    // and vPIC supplies series "B2200" (preserving both "B-Series" and sourceModel "B2200").
    [
      "JM2UF1131K0100001",
      1989,
      "Mazda",
      "B2200",
      { make: "Mazda", model: "B-Series", series: "B2200", trim: "Short Bed" },
      "B-Series",
    ],
    [
      "JM2UF1131K0100002",
      1989,
      "Mazda",
      "B-SERIES",
      { make: "Mazda", model: "B-Series", series: "B2200", trim: "Short Bed" },
      "B-Series",
    ],
    [
      "4F4CR12A2STM10001",
      1995,
      "Mazda",
      "B-Series",
      { make: "Mazda", model: "B-Series", series: null, trim: "Pickup" },
      "B-Series",
    ],
    // 2001 GMC Sierra C3 preserves its factory badge and keeps /cars/gmc/sierra-c3 live.
    [
      "2GTEK69U011364367",
      2001,
      "GMC",
      "SIERRA C3",
      { make: "GMC", model: "Sierra", series: "1500 (1/2 Ton) Luxury", trim: null },
      "Sierra C3",
    ],
    // Existing main legacy RATINGS GM rows remain unchanged so this PR does not unexpectedly
    // rename ~800 existing Sierra150 / YukonXL15 rows outside the newly settled series rules.
    [
      "1GKFK66U72J148375",
      2002,
      "GMC",
      "YUKONXL15",
      { make: "GMC", model: "Yukon XL", series: "1500 (1/2 Ton)", trim: null },
      "Yukon XL 1500 5",
    ],
    [
      "2GTEK69U611209839",
      2001,
      "GMC",
      "SIERRA150",
      { make: "GMC", model: "Sierra", series: "1500", trim: null },
      "Sierra 1500 150",
    ],
    // Dodge Ram with null series stays Ram
    [
      "1D7HA16K22J100001",
      2002,
      "Dodge",
      "Ram",
      { make: "Dodge", model: "Ram", series: null, trim: null },
      "Ram",
    ],
  ] as const;

  for (const [vin, year, make, sourceModel, decoded, expectedModel] of cases) {
    const pattern = PublishedVehicle.pattern(vin, year);
    expect(pattern).not.toBeNull();
    const cache = new Map([[pattern ?? "", { ...decoded, year }]]);

    const resolved = PublishedVehicle.resolve(
      { ...row, vin, year, make, model: sourceModel },
      { indexVersion: 12, storedSourceMake: null, decodes: cache },
    );

    expect(resolved.model).toBe(expectedModel);
    expect(resolved.sourceModel).toBe(sourceModel);
  }
});
