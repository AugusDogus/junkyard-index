import { expect, test } from "bun:test";
import { z } from "zod";
import { beaversText } from "./beavers-html";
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
import { stripInventoryRawText } from "./inventory-html";
import { SourceValidationPolicy } from "./source-validation";

const riteway = HOLLANDERSTORES_YARDS.find((yard) => yard.code === "riteway");

test("riteway registers verified Munford AL yard metadata and ordinary batch scheduling", () => {
  expect(riteway).toEqual({
    source: "hollanderstores",
    code: "riteway",
    tenant: "2128",
    name: "Riteway Auto Salvage",
    logo: "Riteway Auto Salvage",
    operator: "Riteway Auto Salvage",
    address: "49855 Highway 21 South",
    city: "Munford",
    state: "AL",
    postalCode: "36268",
    phone: "(256) 831-6760",
    email: null,
    lat: 33.567641125391,
    lng: -85.857931938449,
    websiteUrl: "https://riteway.hollanderstores.com/",
    minimum: 796,
  });
  if (!riteway) throw new Error("Missing riteway yard");
  expect(hollanderstoresIsSoloYard(riteway)).toBe(false);
});

test("riteway passes opening/closing reconciliation and snapshot quality guards", () => {
  if (!riteway) throw new Error("Missing riteway yard");
  const opening = parseHollanderstoresRoster(body("riteway.html.gz"), riteway);
  const closing = parseHollanderstoresRoster(
    body("riteway-closing.html.gz"),
    riteway,
  );
  expect(closing).toEqual(opening);
  expect(hollanderstoresCensusError(opening, closing)).toBeNull();

  const snapshot = hollanderstoresSnapshot(pages(), hollanderstoresSeed);
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.rejectedYards).toEqual([]);
  expect(snapshot.perYard.find((census) => census.code === "riteway")).toEqual({
    code: "riteway",
    accepted: 2_388,
    rejected: 30,
    duplicates: 0,
    total: 2_418,
  });

  const vehicles = snapshot.vehicles.filter(
    (vehicle) => vehicle.locationCode === "riteway",
  );
  expect(Math.max(1, Math.floor(vehicles.length / 3))).toBe(riteway.minimum);
  for (const vehicle of vehicles) {
    expect(hollanderstoresVin(vehicle.vin)).toBe(vehicle.vin);
    expect(vehicle).toMatchObject({
      locationName: riteway.name,
      locationCity: riteway.city,
      stateAbbr: "AL",
      lat: riteway.lat,
      lng: riteway.lng,
      availableDate: null,
    });
    expect(vehicle.detailsUrl).toStartWith(
      "https://riteway.hollanderstores.com/VehicleDealerShowParts/2128/",
    );
  }
  expect(vehicles.some((vehicle) => vehicle.vin === "JTMZD31V765012164")).toBe(
    false,
  );
  expect(SourceValidationPolicy.minimumUniqueInventory.hollanderstores).toBe(
    HOLLANDERSTORES_YARDS.reduce((sum, yard) => sum + yard.minimum, 0),
  );
}, 30_000);

test("riteway about page, newest donor/part freshness, and Census geocode match verified metadata", () => {
  if (!riteway) throw new Error("Missing riteway yard");
  const about = beaversText(
    stripInventoryRawText(body("riteway-about.html.gz")),
  );
  expect(about).toContain("Riteway Auto Salvage");
  expect(about).toContain("(256) 831-6760");
  expect(about).toContain("49855 Highway 21 South Munford, AL 36268");

  const newest = beaversText(
    stripInventoryRawText(body("riteway-newest-vehicle.html.gz")),
  );
  expect(newest).toContain("VIN 3FAHP07179R216587");
  expect(newest).toContain("Stock# 260845");

  const newestPart = beaversText(
    stripInventoryRawText(body("riteway-newest-part.html.gz")),
  );
  expect(newestPart).toContain("VIN 3FAHP07179R216587");
  expect(newestPart).toContain("Date Acquired 12/24/2026 6:00:00 AM");

  const censusSchema = z.object({
    result: z.object({
      addressMatches: z.array(
        z.object({
          matchedAddress: z.string(),
          coordinates: z.object({
            x: z.number(),
            y: z.number(),
          }),
        }),
      ),
    }),
  });
  const geocode = censusSchema.parse(
    JSON.parse(body("riteway-geocode.json.gz")),
  );
  const match = geocode.result.addressMatches[0];
  expect(geocode.result.addressMatches).toHaveLength(1);
  expect(match?.matchedAddress).toBe("49855 STATE RTE 21, MUNFORD, AL, 36268");
  expect(match?.coordinates.y).toBeCloseTo(riteway.lat, 6);
  expect(match?.coordinates.x).toBeCloseTo(riteway.lng, 6);
});
