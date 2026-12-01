import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import {
  decodeDetail,
  decodeGeo,
  decodeImage,
  decodeLocations,
  decodeMakes,
  decodeRows,
  type PullapartRow,
} from "./wire.ts";

const make = { makeID: 6, makeName: "Acura", dateModified: "", dateCreated: "", rareFind: false };

const location = {
  locationID: 31,
  locationName: "South",
  cityName: "Town",
  stateName: "GA",
  zipCode: "30301",
  siteTypeID: 3,
  address1: "Yard road",
  address2: "",
  phone: "",
};

const nativeLocation = {
  ...location,
  idNumber: 1,
  nameItem: "South",
  phoneCarBuying: "",
  phoneUsedCar: null,
  distanceInMiles: 0,
  taxRate: 0,
  warrantyDays: 0,
  coreDays: 0,
  allowsCashReturns: 0,
  email: "private@example.invalid",
  passcodeForMiscItems: "private",
  retailEmail: "private@example.invalid",
  environmentalFeeRate: 0,
  environmentalFeeCap: 0,
  locationShortName: "South",
};

const row: PullapartRow = {
  vinID: 123,
  ticketID: 510,
  lineID: 2,
  locID: 31,
  locName: "South",
  makeID: 6,
  makeName: "Acura",
  modelID: 2,
  modelName: "MDX",
  modelYear: 2008,
  row: "2",
  vin: "EXAMPLE",
  dateYardOn: null,
  vinDecodedId: null,
  extendedInfo: { trim: "Type S", color: "red" },
};

const group = (exact: readonly PullapartRow[], other: readonly PullapartRow[]) => ({
  locationID: 31,
  exact,
  other,
  inventory: null,
});

const parse = (groups: readonly ReturnType<typeof group>[]) =>
  decodeRows(JSON.stringify(groups), 31, 6);

test("directories retain public fields, normalize order and reject ambiguous membership", () => {
  expect(
    Effect.runSync(
      decodeLocations(JSON.stringify([nativeLocation, { ...nativeLocation, locationID: 3 }])),
    ),
  ).toEqual([{ ...location, locationID: 3 }, location]);
  expect(Effect.runSync(decodeMakes(JSON.stringify([make, { ...make, makeID: 2 }])))).toEqual([
    { ...make, makeID: 2 },
    make,
  ]);

  for (const body of ["[]", "[{}]", "<html>", JSON.stringify([nativeLocation, nativeLocation])]) {
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeLocations(body))))).toBe(true);
  }

  expect(
    Result.isFailure(Effect.runSync(Effect.result(decodeMakes(JSON.stringify([make, make]))))),
  ).toBe(true);
});

test("within a make the first nonblank trimmed VIN wins across exact then other in native row order", () => {
  const duplicate = { ...row, vin: " EXAMPLE ", ticketID: 511, extendedInfo: { color: "Blue" } };
  const alternative = { ...row, vin: "OTHER", makeID: 14 };
  const lower = { ...row, vin: "example" };
  expect(
    Effect.runSync(
      parse([
        group(
          [
            { ...row, vin: "  " },
            { ...row, vin: " EXAMPLE " },
          ],
          [duplicate, alternative, lower],
        ),
      ]),
    ),
  ).toEqual([row, alternative, lower]);
  expect(Effect.runSync(parse([group([], [])]))).toEqual([]);
});

test("ambiguous, missing or foreign yard groups and foreign publishing rows fail", () => {
  for (const groups of [
    [],
    [group([], []), group([], [])],
    [{ ...group([], []), locationID: 8 }],
    [group([row], [{ ...row, locID: 8 }])],
    [group([{ ...row, makeID: 5 }], [])],
  ]) {
    expect(Result.isFailure(Effect.runSync(Effect.result(parse(groups))))).toBe(true);
  }
});

test("detail, photo and ZIP responses preserve native empty values and verify the coordinates", () => {
  expect(
    Effect.runSync(decodeDetail('{"color":"red","transSpeeds":"5","ignored":"field"}')),
  ).toEqual({ color: "red", transSpeeds: "5" });
  expect(Result.isFailure(Effect.runSync(Effect.result(decodeDetail('{"engineSize":{}}'))))).toBe(
    true,
  );

  expect(Effect.runSync(decodeDetail('{"color":null}'))).toEqual({ color: null });

  expect(Effect.runSync(decodeDetail("{}"))).toEqual({});
  expect(
    Result.isFailure(
      Effect.runSync(Effect.result(decodeDetail('{"error":"provider unavailable"}'))),
    ),
  ).toBe(true);

  for (const webPath of ["", "   ", " Error retrieving image "]) {
    expect(Effect.runSync(decodeImage(JSON.stringify({ webPath, filePath: "" })))).toBeNull();
  }

  expect(
    Effect.runSync(decodeImage('{"webPath":" https://example.invalid/photo ","filePath":""}')),
  ).toBe("https://example.invalid/photo");

  const place = {
    latitude: "33.2",
    longitude: "-84.5",
    "place name": "Town",
    state: "Georgia",
    "state abbreviation": "GA",
  };

  expect(
    Effect.runSync(decodeGeo(JSON.stringify({ places: [place, { ...place, latitude: "0" }] }))),
  ).toEqual({ lat: 33.2, lng: -84.5 });

  for (const places of [
    [],
    [{ ...place, latitude: "91" }],
    [{ ...place, longitude: "invalid" }],
    [{ ...place, latitude: "35junk" }],
    [{ ...place, longitude: " " }],
  ]) {
    expect(
      Result.isFailure(Effect.runSync(Effect.result(decodeGeo(JSON.stringify({ places }))))),
    ).toBe(true);
  }
});
