import { expect, test } from "bun:test";
import { Schema } from "effect";
import { PypFilterResponse, PypLocation } from "./native.ts";
import { pypYard, transformPypVehicle } from "./vehicle.ts";

const location = Schema.decodeUnknownSync(PypLocation)({
  LocationCode: "1290",
  LocationPageURL: "/locations/ca/riverside/3760-pyrite-street/",
  Name: "Riverside",
  DisplayName: "Riverside",
  Address: "3760 Pyrite St.",
  City: "Riverside",
  State: "stale state",
  StateAbbr: "ca",
  Zip: "92509",
  Phone: "(800) 962-2277",
  Lat: 34.022324,
  Lng: -117.464737,
  Distance: 0,
  LegacyCode: "290",
  Primo: "",
  Urls: {
    Store: "/inventory/riverside-1290/",
    Interchange: "",
    Inventory: "/inventory/riverside-1290/",
    Prices: "/prices/riverside-1290/",
    Directions: "",
    SellACar: "",
    Contact: "",
    CustomerServiceChat: null,
    CarbuyChat: null,
    Deals: "",
    Parts: "/parts/riverside-1290/",
  },
});

const raw = {
  YardCode: "1290",
  Year: "2016",
  Make: "BMW",
  Model: "3 SERIES",
  InYardDate: "2026-11-18T06:00:00-05:00",
  StockNumber: "",
  Vin: "SYNTHETIC",
  Photos: [
    { PhotoPath: "first", IsPrimary: false, IsInternal: false, InventoryPhoto: true },
    { PhotoPath: "primary", IsPrimary: true, IsInternal: true, InventoryPhoto: false },
  ],
};

const response = {
  Success: true,
  Errors: [],
  Messages: [],
  ResponseData: {
    Request: { YardCode: ["1290"], Filter: "", FilterDeals: false, PageSize: 500, PageNumber: 1 },
    Vehicles: [{ ...raw, Row: null, SpaceNumber: " 12/13 ", Color: "[grey/silver]", Extra: true }],
  },
};

const decode = Schema.decodeUnknownSync(PypFilterResponse);

test("defaults absent and null bulk labels while rejecting malformed required fields", () => {
  const vehicle = decode(response).ResponseData.Vehicles[0];
  expect(vehicle).toMatchObject({
    Section: "",
    Row: "",
    SpaceNumber: " 12/13 ",
    Color: "[grey/silver]",
  });

  expect(() =>
    decode({
      ...response,
      ResponseData: { ...response.ResponseData, Vehicles: [{ ...raw, Row: 2 }] },
    }),
  ).toThrow();
  expect(() =>
    decode({
      ...response,
      ResponseData: {
        ...response.ResponseData,
        Vehicles: [{ ...raw, Photos: [{ PhotoPath: "missing flags" }] }],
      },
    }),
  ).toThrow();
  expect(() => Schema.decodeUnknownSync(PypLocation)({ ...location, Lat: Infinity })).toThrow();
});

test("projects the store, date, links, photo preference and accepted yard positions", () => {
  const v = decode(response).ResponseData.Vehicles[0];

  if (!v) throw new Error("Fixture omitted the PYP vehicle.");

  expect(transformPypVehicle(v, location)).toEqual({
    vin: raw.Vin,
    source: "pyp",
    year: 2016,
    make: "BMW",
    model: "3 SERIES",
    color: "Silver",
    stockNumber: null,
    imageUrl: "primary",
    availableDate: "2026-11-18T11:00:00.000Z",
    locationCode: "1290",
    locationName: "Riverside",
    locationCity: "Riverside",
    state: "California",
    stateAbbr: "CA",
    lat: 34.022324,
    lng: -117.464737,
    section: null,
    row: null,
    space: "12/13",
    detailsUrl: "https://www.pyp.com/inventory/riverside-1290/2016-bmw-3-series/",
    partsUrl: "https://www.pyp.com/parts/riverside-1290/?year=2016&make=BMW&model=3 SERIES",
    pricesUrl: "https://www.pyp.com/prices/riverside-1290/",
    engine: null,
    trim: null,
    transmission: null,
  });
  expect(transformPypVehicle({ ...v, Vin: "" }, location)).toBeNull();
  expect(transformPypVehicle({ ...v, YardCode: "0000" }, location)).toBeNull();

  const changed = {
    ...v,
    InYardDate: "invalid",
    Section: "Not Assigned",
    Row: "<b>1</b>",
    SpaceNumber: "A".repeat(41),
    Color: "other",
    Photos: v.Photos.map((photo) => ({ ...photo, IsPrimary: false })),
  };

  expect(
    transformPypVehicle(changed, {
      ...location,
      State: "northwest territories",
      StateAbbr: "",
      Urls: { ...location.Urls, Prices: "", Parts: "" },
    }),
  ).toMatchObject({
    availableDate: null,
    section: null,
    row: null,
    space: null,
    color: null,
    imageUrl: "first",
    state: "Northwest Territories",
    stateAbbr: "NT",
    partsUrl: null,
    pricesUrl: null,
  });
  expect(transformPypVehicle(v, { ...location, State: "", StateAbbr: "" })).toMatchObject({
    state: "Unknown",
    stateAbbr: "",
  });
  expect(transformPypVehicle(v, { ...location, State: "new york", StateAbbr: "zz" })).toMatchObject(
    {
      state: "new york",
      stateAbbr: "",
    },
  );
});

test("retains contact coordinates and falls back only to a matching store page", () => {
  expect(pypYard(location)).toEqual({
    source: "pyp",
    code: "1290",
    name: "LKQ Pick Your Part - Riverside",
    operator: "LKQ Pick Your Part",
    address: "3760 Pyrite St.",
    city: "Riverside",
    state: "CA",
    postalCode: "92509",
    lat: 34.022324,
    lng: -117.464737,
    websiteUrl: "https://www.pyp.com/locations/ca/riverside/3760-pyrite-street/",
    phone: "(800) 962-2277",
    email: null,
  });

  const wrong = {
    ...location,
    Name: "Pick Your Part Riverside",
    Lat: 0,
    Lng: 0,
    LocationPageURL: "/inventory/somewhere-9999/",
  };

  expect(pypYard(wrong)).toMatchObject({
    name: wrong.Name,
    lat: null,
    lng: null,
    websiteUrl: "https://www.pyp.com/inventory/riverside-1290/",
  });
  expect(
    pypYard({ ...wrong, Urls: { ...wrong.Urls, Store: "https://example.invalid/" } }).websiteUrl,
  ).toBeNull();
  expect(pypYard({ ...wrong, State: "new jersey", StateAbbr: "" }).state).toBe("NJ");
});
