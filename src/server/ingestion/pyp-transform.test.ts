import { describe, expect, test } from "bun:test";
import type { Location } from "~/lib/types";
import { parsePypVehicleTitle, type PypVehicleCard } from "./pyp-api";
import { transformPypVehicle } from "./pyp-transform";
import { pypYard } from "./yard-metadata";

const mockLocation: Location = {
  locationCode: "1265",
  locationPageURL: "/locations/ca/anaheim/1235-s-beach-boulevard",
  name: "Pick Your Part - Anaheim",
  displayName: "Anaheim",
  address: "1235 S Beach Boulevard",
  city: "Anaheim",
  state: "California",
  stateAbbr: "CA",
  zip: "92804-4804",
  phone: "(800) 962-2277",
  lat: 33.816039,
  lng: -117.994843,
  distance: 0,
  legacyCode: "519",
  primo: "",
  source: "pyp",
  urls: {
    store: "/locations/ca/anaheim/1235-s-beach-boulevard",
    interchange: "/yard-inventory/find-parts/1235-s-beach-boulevard",
    inventory: "/yard-inventory/1235-s-beach-boulevard",
    prices: "/yard-inventory/prices/1235-s-beach-boulevard",
    directions: "",
    sellACar: "",
    contact: "",
    customerServiceChat: null,
    carbuyChat: null,
    deals: "",
    parts: "/yard-inventory/find-parts/1235-s-beach-boulevard",
  },
};

const locationMap = new Map<string, Location>([["1265", mockLocation]]);

describe("transformPypVehicle", () => {
  test("transforms a complete vehicle card correctly", () => {
    const input: PypVehicleCard = {
      yardCode: "1265",
      title: "2013 HYUNDAI ELANTRA",
      year: "2013",
      make: "HYUNDAI",
      model: "ELANTRA",
      color: "Red",
      stockNumber: "1265-170942",
      section: "CARS",
      row: "6",
      space: "11",
      vin: "5NPDH4AE3DH394372",
      availableDate: "12/21/2026",
      images: [
        "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_27013067_front_left_corner.jpg?w=500&h=500",
        "https://cdn.pypapps.com/carbuy/CAR-BACK-LEFT_27013067_rear_left_corner.jpg?w=500&h=500",
      ],
      url: "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2013-hyundai-elantra/5NPDH4AE3DH394372",
      partsHref:
        "/yard-inventory/find-parts/1235-s-beach-boulevard?year=2013&make=HYUNDAI&model=ELANTRA",
    };

    const result = transformPypVehicle(input, locationMap);

    expect(result).not.toBeNull();
    expect(result?.vin).toBe("5NPDH4AE3DH394372");
    expect(result?.source).toBe("pyp");
    expect(result?.year).toBe(2013);
    expect(result?.make).toBe("Hyundai");
    expect(result?.model).toBe("ELANTRA");
    expect(result?.color).toBe("Red");
    expect(result?.stockNumber).toBe("1265-170942");
    expect(result?.imageUrl).toBe(
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_27013067_front_left_corner.jpg?w=500&h=500",
    );
    expect(result?.availableDate).toBe("2026-12-21T00:00:00.000Z");
    expect(result?.locationName).toBe("Pick Your Part - Anaheim");
    expect(result?.locationCity).toBe("Anaheim");
    expect(result?.state).toBe("California");
    expect(result?.stateAbbr).toBe("CA");
    expect(result?.lat).toBe(33.816039);
    expect(result?.lng).toBe(-117.994843);
    expect(result?.section).toBe("CARS");
    expect(result?.row).toBe("6");
    expect(result?.space).toBe("11");
    expect(result?.detailsUrl).toBe(
      "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2013-hyundai-elantra/5NPDH4AE3DH394372",
    );
    expect(result?.partsUrl).toBe(
      "https://www.pyp.com/yard-inventory/find-parts/1235-s-beach-boulevard?year=2013&make=HYUNDAI&model=ELANTRA",
    );
    expect(result?.pricesUrl).toBe(
      "https://www.pyp.com/yard-inventory/prices/1235-s-beach-boulevard",
    );
  });

  test("returns null for vehicle without VIN", () => {
    const input: PypVehicleCard = {
      yardCode: "1265",
      title: "2004 TOYOTA SIENNA",
      year: "2004",
      make: "TOYOTA",
      model: "SIENNA",
      color: "White",
      stockNumber: "1265-41225",
      section: "Yard",
      row: "5",
      space: "12",
      vin: "",
      availableDate: "12/20/2026",
      images: [],
      url: "",
      partsHref: null,
    };

    expect(transformPypVehicle(input, locationMap)).toBeNull();
  });

  test("handles missing photos and falls back to generated canonical URLs", () => {
    const input: PypVehicleCard = {
      yardCode: "1265",
      title: "2015 FORD FOCUS",
      year: "2015",
      make: "FORD",
      model: "FOCUS",
      color: "Red",
      stockNumber: "1265-12345",
      section: "Yard",
      row: "3",
      space: "7",
      vin: "1FADP3F29FL123456",
      availableDate: "2026-01-15T10:00:00Z",
      images: [],
      url: "",
      partsHref: null,
    };

    const result = transformPypVehicle(input, locationMap);
    expect(result).not.toBeNull();
    expect(result?.imageUrl).toBeNull();
    expect(result?.availableDate).toBe("2026-01-15T10:00:00.000Z");
    expect(result?.detailsUrl).toBe(
      "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2015-ford-focus/1FADP3F29FL123456",
    );
    expect(result?.partsUrl).toBe(
      "https://www.pyp.com/yard-inventory/find-parts/1235-s-beach-boulevard?year=2015&make=Ford&model=FOCUS",
    );
  });

  test("handles unknown location code gracefully", () => {
    const input: PypVehicleCard = {
      yardCode: "9999",
      title: "2018 CHEVROLET MALIBU",
      year: "2018",
      make: "CHEVROLET",
      model: "MALIBU",
      color: "Black",
      stockNumber: "9999-00001",
      section: "Yard",
      row: "1",
      space: "1",
      vin: "1G1ZD5ST8JF100001",
      availableDate: "12/10/2026",
      images: [],
      url: "",
      partsHref: null,
    };

    expect(transformPypVehicle(input, locationMap)).toBeNull();
  });

  test("normalizes empty optional fields to null", () => {
    const input: PypVehicleCard = {
      yardCode: "1265",
      title: "2010 NISSAN ALTIMA",
      year: "2010",
      make: "NISSAN",
      model: "ALTIMA",
      color: "",
      stockNumber: "",
      section: "",
      row: "",
      space: "",
      vin: "1N4AL2AP6AN400001",
      availableDate: "",
      images: [],
      url: "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2010-nissan-altima/1N4AL2AP6AN400001",
      partsHref: null,
    };

    const result = transformPypVehicle(input, locationMap);
    expect(result).not.toBeNull();
    expect(result?.color).toBeNull();
    expect(result?.stockNumber).toBeNull();
    expect(result?.section).toBeNull();
    expect(result?.row).toBeNull();
    expect(result?.space).toBeNull();
    expect(result?.availableDate).toBeNull();
  });

  test("normalizes make and color casing", () => {
    const input: PypVehicleCard = {
      yardCode: "1265",
      title: "2011 BMW 328I",
      year: "2011",
      make: "BMW",
      model: "328I",
      color: "[BLACK]",
      stockNumber: "1265-99999",
      section: "A",
      row: "2",
      space: "3",
      vin: "WBAKE5C58BE123456",
      availableDate: "01/15/2026",
      images: [],
      url: "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2011-bmw-328i/WBAKE5C58BE123456",
      partsHref: null,
    };

    const result = transformPypVehicle(input, locationMap);
    expect(result?.make).toBe("BMW");
    expect(result?.color).toBe("Black");
    expect(result?.availableDate).toBe("2026-01-15T00:00:00.000Z");
  });
});

describe("parsePypVehicleTitle", () => {
  test.each([
    [
      "2010 MERCEDES-BENZ E350",
      { year: "2010", make: "Mercedes-Benz", model: "E350" },
    ],
    [
      "2014 LAND ROVER RANGE ROVER EVOQUE",
      { year: "2014", make: "Land Rover", model: "RANGE ROVER EVOQUE" },
    ],
    [
      "2019 ALFA ROMEO GIULIA",
      { year: "2019", make: "Alfa Romeo", model: "GIULIA" },
    ],
    [
      "2009 CHEVROLET EXPRESS 2500",
      { year: "2009", make: "Chevrolet", model: "EXPRESS 2500" },
    ],
    [
      "2014 CHRYSLER TOWN & COUNTRY",
      { year: "2014", make: "Chrysler", model: "TOWN & COUNTRY" },
    ],
  ])("parses %s cleanly", (title, expected) => {
    expect(parsePypVehicleTitle(title)).toEqual(expected);
  });
});

test("PYP yard metadata stores the matching location page and contact info", () => {
  expect(pypYard(mockLocation)).toMatchObject({
    source: "pyp",
    code: "1265",
    name: "Pick Your Part - Anaheim",
    operator: "LKQ Pick Your Part",
    address: "1235 S Beach Boulevard",
    phone: "(800) 962-2277",
    postalCode: "92804-4804",
    websiteUrl:
      "https://www.pyp.com/locations/ca/anaheim/1235-s-beach-boulevard",
  });
  for (const locationPageURL of [
    "https://www.pyp.com/",
    "https://www.pyp.com/inventory/other-yard-9999/",
    "https://www.pyp.com/yard-inventory",
    "javascript:alert(1)",
  ]) {
    expect(
      pypYard({
        ...mockLocation,
        locationPageURL,
        urls: { ...mockLocation.urls, store: locationPageURL },
      }).websiteUrl,
    ).toBeNull();
  }
});

test("PYP yard metadata accepts encoded location slugs and yard-inventory URLs", () => {
  expect(
    pypYard({
      ...mockLocation,
      locationCode: "1217",
      locationPageURL: "/locations/tn/chattanooga/400%20Workman%20Road",
    }).websiteUrl,
  ).toBe("https://www.pyp.com/locations/tn/chattanooga/400%20Workman%20Road");
  expect(
    pypYard({
      ...mockLocation,
      locationPageURL: "/yard-inventory/1235-s-beach-boulevard",
    }).websiteUrl,
  ).toBe("https://www.pyp.com/yard-inventory/1235-s-beach-boulevard");
});
