import { expect, test } from "bun:test";
import { reusablePullapartEnrichment } from "./cache.ts";
import { pullapartVehicle, pullapartYard } from "./vehicle.ts";
import type { PullapartRow } from "./wire.ts";

const location = {
  locationID: 31,
  locationName: "Atlanta South",
  cityName: "Conley",
  stateName: "Georgia",
  zipCode: "30288",
  siteTypeID: 3,
  address1: "Depot Road",
  address2: "Suite B",
  phone: "555-0100",
};

const geo = { lat: 33.6, lng: -84.3 };

const row: PullapartRow = {
  vinID: 111,
  ticketID: 510,
  lineID: 2,
  locID: 31,
  locName: "South",
  makeID: 6,
  makeName: " ACURA ",
  modelID: 2,
  modelName: " MDX ",
  modelYear: 2008,
  row: 0,
  vin: " EXAMPLE ",
  dateYardOn: "2026-01-22T23:45:12-06:00",
  vinDecodedId: null,
  extendedInfo: {
    trim: " Base ",
    exteriorColor: "grey",
    engineDescription: "inline engine",
    transmissionDescription: "inline transmission",
  },
};

const enrichment = {
  imageUrl: "https://example.invalid/photo",
  detail: {
    engineSize: "3.5",
    engineBlock: "V",
    engineCylinders: "6",
    engineAspiration: "N/A",
    transType: "A",
    transSpeeds: 5,
    color: "BLACK",
    trim: " Touring ",
  },
};

test("vehicles use native stock, yard, row, date, brand links and formatted enrichment", () => {
  expect(pullapartVehicle(row, location, geo, enrichment)).toEqual({
    source: "pullapart",
    vin: "EXAMPLE",
    year: 2008,
    make: "Acura",
    model: "MDX",
    stockNumber: "510",
    color: "Black",
    imageUrl: "https://example.invalid/photo",
    availableDate: "2026-01-22T00:00:00.000Z",
    locationCode: "31",
    locationName: "Pull-A-Part - Atlanta South",
    locationCity: "Conley",
    state: "Georgia",
    stateAbbr: "GA",
    ...geo,
    section: null,
    row: "0",
    space: null,
    detailsUrl:
      "https://www.pullapart.com/inventory/search/?LocationID=31&LocationPage=True&Locations=31&MakeID=6&Models=2&Years=2008#results",
    partsUrl: null,
    pricesUrl: null,
    engine: "3.5L V6",
    trim: "Touring",
    transmission: "5-Speed Automatic",
  });
  expect(pullapartVehicle({ ...row, locID: 32 }, location, geo, enrichment)).toBeNull();
});

test("inline details remain available during a cache hit and a null cached photo stays empty", () => {
  const cached = {
    engine: null,
    trim: "Previously seen",
    color: null,
    imageUrl: null,
    transmission: null,
  };

  const vehicle = pullapartVehicle(
    { ...row, dateYardOn: "2026-02-30", row: " A " },
    { ...location, siteTypeID: 5, stateName: "yt" },
    geo,
    { cached },
  );

  expect(vehicle).toMatchObject({
    engine: "inline engine",
    color: "Gray",
    trim: "Previously seen",
    transmission: "inline transmission",
    imageUrl: null,
    availableDate: null,
    row: "A",
    locationName: "U-Pull-&-Pay - Atlanta South",
    state: "Yukon",
    stateAbbr: "YT",
  });
  expect(vehicle?.detailsUrl).toStartWith("https://www.upullandpay.com/");

  const empty = pullapartVehicle(
    { ...row, extendedInfo: [], dateYardOn: "n/a" },
    { ...location, cityName: " ", stateName: " " },
    geo,
    { detail: null, imageUrl: null },
  );

  expect(empty).toMatchObject({
    locationCity: "Unknown",
    state: "Unknown",
    stateAbbr: "",
    availableDate: null,
    engine: null,
    trim: null,
    color: null,
  });
});

test("yard metadata publishes contact and address fields with no geocoded yard coordinates", () => {
  expect(pullapartYard(location)).toEqual({
    source: "pullapart",
    code: "31",
    name: "Pull-A-Part - Atlanta South",
    operator: "Pull-A-Part",
    address: "Depot Road, Suite B",
    city: "Conley",
    state: "GA",
    postalCode: "30288",
    websiteUrl: null,
    phone: "555-0100",
    email: null,
    lat: null,
    lng: null,
  });
});

test("cache keys require the source, VIN, stock and yard and refresh the same cohort each week", () => {
  const fields = { color: "Gray", engine: null, trim: "Base", transmission: null, imageUrl: null };

  const stored = {
    ...fields,
    vin: "EXAMPLE",
    source: "pullapart",
    stockNumber: "510",
    locationCode: "31",
  };

  const days = Array.from({ length: 7 }, (_, day) => day);
  const refresh = days.filter((day) => reusablePullapartEnrichment(row, stored, day) === null);
  expect(refresh).toHaveLength(1);
  expect(days.filter((day) => reusablePullapartEnrichment(row, stored, day + 7) === null)).toEqual(
    refresh,
  );
  const reuseDay = days.find((day) => !refresh.includes(day)) ?? -1;
  expect(reusablePullapartEnrichment(row, stored, reuseDay)).toEqual(fields);

  for (const invalid of [
    undefined,
    { ...stored, stockNumber: "511" },
    { ...stored, locationCode: "32" },
    { ...stored, vin: "example" },
    { ...stored, source: "other" },
  ]) {
    expect(reusablePullapartEnrichment(row, invalid, reuseDay)).toBeNull();
  }

  expect(reusablePullapartEnrichment(row, stored, NaN)).toBeNull();
});
