import { expect, test } from "bun:test";
import { z } from "zod";
import { beaversText } from "./beavers-html";
import { stripInventoryRawText } from "./inventory-html";
import { hollanderstoresCensusError } from "./hollanderstores-census";
import { hollanderstoresSeed } from "./hollanderstores-client";
import { parseHollanderstoresRoster } from "./hollanderstores-parser";
import { hollanderstoresSnapshot } from "./hollanderstores-snapshot";
import {
  hollanderstoresFixtureBody as body,
  hollanderstoresFixturePages as pages,
} from "./hollanderstores-test-fixtures";
import { hollanderstoresVin } from "./hollanderstores-vin";
import {
  HOLLANDERSTORES_YARDS,
  hollanderstoresIsSoloYard,
} from "./hollanderstores-yard-metadata";
import { SourceValidationPolicy } from "./source-validation";

const vatchers = HOLLANDERSTORES_YARDS.find((yard) => yard.code === "vatchers");

test("vatchers registers verified St. John's NL yard metadata and solo scheduling", () => {
  expect(vatchers).toEqual({
    source: "hollanderstores",
    code: "vatchers",
    tenant: "4081",
    name: "Vatcher's Used Auto Parts",
    logo: "Vatchers Used Parts",
    operator: "Vatcher's Used Auto Parts",
    address: "225 Thorburn Rd",
    city: "St. John's",
    state: "NL",
    postalCode: "A1B 3M9",
    phone: "(709) 722-7476",
    email: null,
    lat: 47.5668652,
    lng: -52.7767641,
    websiteUrl: "https://vatchers.hollanderstores.com/",
    minimum: 1_248,
  });
  if (!vatchers) throw new Error("Missing vatchers yard");
  expect(hollanderstoresIsSoloYard(vatchers)).toBe(true);
});

test("vatchers passes opening/closing reconciliation and snapshot quality guards", () => {
  if (!vatchers) throw new Error("Missing vatchers yard");
  const opening = parseHollanderstoresRoster(body("vatchers.html.gz"), vatchers);
  const closing = parseHollanderstoresRoster(
    body("vatchers-closing.html.gz"),
    vatchers,
  );
  expect(closing).toEqual(opening);
  expect(hollanderstoresCensusError(opening, closing)).toBeNull();

  const snapshot = hollanderstoresSnapshot(pages(), hollanderstoresSeed);
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.rejectedYards).toEqual([]);
  expect(
    snapshot.perYard.find((census) => census.code === "vatchers"),
  ).toEqual({
    code: "vatchers",
    accepted: 3_746,
    rejected: 60,
    duplicates: 0,
    total: 3_806,
  });

  const vehicles = snapshot.vehicles.filter(
    (vehicle) => vehicle.locationCode === "vatchers",
  );
  expect(Math.max(1, Math.floor(vehicles.length / 3))).toBe(vatchers.minimum);
  for (const vehicle of vehicles) {
    expect(hollanderstoresVin(vehicle.vin)).toBe(vehicle.vin);
    expect(vehicle).toMatchObject({
      locationName: vatchers.name,
      locationCity: vatchers.city,
      stateAbbr: "NL",
      lat: vatchers.lat,
      lng: vatchers.lng,
      availableDate: null,
    });
    expect(vehicle.detailsUrl).toStartWith(
      "https://vatchers.hollanderstores.com/VehicleDealerShowParts/4081/",
    );
  }
  expect(
    vehicles.some((vehicle) => vehicle.vin === "3G1JC51T5NS804630"),
  ).toBe(false);
  expect(SourceValidationPolicy.minimumUniqueInventory.hollanderstores).toBe(
    HOLLANDERSTORES_YARDS.reduce((sum, yard) => sum + yard.minimum, 0),
  );
}, 30_000);

test("vatchers about page, newest donor page, and OSM geocode match verified metadata", () => {
  if (!vatchers) throw new Error("Missing vatchers yard");
  const about = beaversText(stripInventoryRawText(body("vatchers-about.html.gz")));
  expect(about).toContain("Vatchers Used Parts");
  expect(about).toContain("(709) 722-7476");
  expect(about).toContain("St Johns, NL A1B 3M9");

  const newest = beaversText(
    stripInventoryRawText(body("vatchers-newest-vehicle.html.gz")),
  );
  expect(newest).toContain("VIN JTEBU5JR0B5044010");
  expect(newest).toContain("Stock# FJ0076");

  const nominatimSchema = z.array(
    z.object({
      osm_type: z.string(),
      osm_id: z.number(),
      lat: z.string(),
      lon: z.string(),
      class: z.string(),
      type: z.string(),
      name: z.string(),
    }),
  );
  const geocode = nominatimSchema.parse(
    JSON.parse(body("vatchers-geocode.json.gz")),
  );
  const match = geocode[0];
  expect(match).toMatchObject({
    osm_type: "way",
    osm_id: 1308859663,
    class: "shop",
    type: "car_parts",
    name: "Vatcher's Used Auto Parts",
  });
  expect(Number(match?.lat)).toBeCloseTo(vatchers.lat, 6);
  expect(Number(match?.lon)).toBeCloseTo(vatchers.lng, 6);
});
