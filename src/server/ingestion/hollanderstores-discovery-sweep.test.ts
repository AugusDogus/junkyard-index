import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { beaversText } from "./beavers-html";
import { stripInventoryRawText } from "./inventory-html";
import { hollanderstoresCensusError } from "./hollanderstores-census";
import { hollanderstoresSeed } from "./hollanderstores-client";
import { hollanderstoresMissing } from "./hollanderstores-cursor";
import { parseHollanderstoresRoster } from "./hollanderstores-parser";
import { hollanderstoresSnapshot } from "./hollanderstores-snapshot";
import {
  hollanderstoresFixtureBody as body,
  hollanderstoresFixtureBytes as bytes,
  hollanderstoresFixturePages as pages,
} from "./hollanderstores-test-fixtures";
import { hollanderstoresVin } from "./hollanderstores-vin";
import {
  HOLLANDERSTORES_YARDS,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";
import { IngestionSourceFlags } from "./ingestion-source-flags";
import { SourceValidationPolicy } from "./source-validation";

const ADDED_CODES = [
  "autorecycling",
  "autoworld",
  "aceautoparts",
  "bluelicktruck",
  "aadco",
  "allstarautopart",
  "canddautopart",
] as const;

const additions = HOLLANDERSTORES_YARDS.filter((yard) =>
  (ADDED_CODES as readonly string[]).includes(yard.code),
);

const root = `${import.meta.dir}/hollanderstores-test-fixtures/discovery-sweep/`;
const receipts = z
  .array(
    z.object({
      key: z.string(),
      url: z.string().url(),
      method: z.enum(["GET", "POST"]),
      status: z.literal(200),
      bytes: z.number().int().positive(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      file: z.string(),
    }),
  )
  .parse(JSON.parse(readFileSync(root + "requests.json", "utf8")));

test("discovery sweep registers seven verified yards across US and Canada and excludes domsauto", () => {
  expect(additions.map((yard) => yard.code)).toEqual([...ADDED_CODES]);
  expect(
    HOLLANDERSTORES_YARDS.map((yard): string => yard.code).includes("domsauto"),
  ).toBe(false);
  expect(
    additions.map(({ code, tenant, state, address, minimum }) => ({
      code,
      tenant,
      state,
      address,
      minimum,
    })),
  ).toEqual([
    {
      code: "autorecycling",
      tenant: "888",
      state: "BC",
      address: "1676 Shuswap Ave",
      minimum: 2_210,
    },
    {
      code: "autoworld",
      tenant: "3533",
      state: "AL",
      address: "7980 Tanner Williams Rd",
      minimum: 436,
    },
    {
      code: "aceautoparts",
      tenant: "3144",
      state: "NY",
      address: "1028 Long Island Ave",
      minimum: 90,
    },
    {
      code: "bluelicktruck",
      tenant: "4037",
      state: "KY",
      address: "4222 E Blue Lick Rd",
      minimum: 67,
    },
    {
      code: "aadco",
      tenant: "2735",
      state: "ON",
      address: "38 Hansen Rd S",
      minimum: 38,
    },
    {
      code: "allstarautopart",
      tenant: "2993",
      state: "MO",
      address: "6101 E. 32nd St",
      minimum: 26,
    },
    {
      code: "canddautopart",
      tenant: "687",
      state: "TX",
      address: "205 W Mockingbird Ln",
      minimum: 18,
    },
  ]);
});

test("all seven yards pass opening/closing reconciliation and snapshot quality guards", () => {
  const snapshot = hollanderstoresSnapshot(pages(), hollanderstoresSeed);
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.rejectedYards).toEqual([]);
  expect(
    snapshot.perYard.filter((census) =>
      additions.some((yard) => yard.code === census.code),
    ),
  ).toEqual([
    {
      code: "autorecycling",
      accepted: 6_632,
      rejected: 133,
      duplicates: 0,
      total: 6_765,
    },
    {
      code: "autoworld",
      accepted: 1_308,
      rejected: 8,
      duplicates: 0,
      total: 1_316,
    },
    {
      code: "aceautoparts",
      accepted: 272,
      rejected: 5,
      duplicates: 0,
      total: 277,
    },
    {
      code: "bluelicktruck",
      accepted: 203,
      rejected: 8,
      duplicates: 0,
      total: 211,
    },
    {
      code: "aadco",
      accepted: 115,
      rejected: 3,
      duplicates: 0,
      total: 118,
    },
    {
      code: "allstarautopart",
      accepted: 78,
      rejected: 0,
      duplicates: 0,
      total: 78,
    },
    {
      code: "canddautopart",
      accepted: 54,
      rejected: 0,
      duplicates: 0,
      total: 54,
    },
  ]);

  for (const yard of additions) {
    const opening = parseHollanderstoresRoster(
      body(yard.code + ".html.gz"),
      yard,
    );
    const closing = parseHollanderstoresRoster(
      body(yard.code + "-closing.html.gz"),
      yard,
    );
    expect(closing).toEqual(opening);
    expect(hollanderstoresCensusError(opening, closing)).toBeNull();

    const vehicles = snapshot.vehicles.filter(
      (vehicle) => vehicle.locationCode === yard.code,
    );
    expect(Math.max(1, Math.floor(vehicles.length / 3))).toBe(yard.minimum);
    for (const vehicle of vehicles) {
      expect(hollanderstoresVin(vehicle.vin)).toBe(vehicle.vin);
      expect(vehicle).toMatchObject({
        locationName: yard.name,
        locationCity: yard.city,
        stateAbbr: yard.state,
        lat: yard.lat,
        lng: yard.lng,
        availableDate: null,
      });
      expect(vehicle.detailsUrl).toStartWith(
        `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/`,
      );
    }
  }

  expect(IngestionSourceFlags.resolve({})).toContain("hollanderstores");
  expect(SourceValidationPolicy.minimumUniqueInventory.hollanderstores).toBe(
    HOLLANDERSTORES_YARDS.reduce((sum, yard) => sum + yard.minimum, 0),
  );
}, 30_000);

test("newest native part details prove December 2026 acquisition freshness for every yard", () => {
  const controls = [
    {
      code: "autorecycling",
      vin: "KNAGR4A65C5252527",
      stock: "26L017",
      date: "12/23/2026",
    },
    {
      code: "autoworld",
      vin: "19XFC2F64KE041055",
      stock: "226345",
      date: "12/15/2026",
    },
    {
      code: "aceautoparts",
      vin: "WA1TFAFL1GA004270",
      stock: "K631",
      date: "12/22/2026",
    },
    {
      code: "bluelicktruck",
      vin: "JN8AZ08T57W505052",
      stock: "260354",
      date: "12/23/2026",
    },
    {
      code: "aadco",
      vin: "WBA3B3C50DF544644",
      stock: "036393",
      date: "12/8/2026",
    },
    {
      code: "allstarautopart",
      vin: "3GYFNBE32ES569727",
      stock: "AP164",
      date: "12/22/2026",
    },
    {
      code: "canddautopart",
      vin: "1FTSW20P36ED36480",
      stock: "260141",
      date: "12/18/2026",
    },
  ] as const;

  for (const control of controls) {
    const yard = additions.find((item) => item.code === control.code);
    if (!yard) throw new Error(`Missing yard ${control.code}`);
    const opening = parseHollanderstoresRoster(
      body(yard.code + ".html.gz"),
      yard,
    );
    expect(opening.rows).toContainEqual(
      expect.objectContaining({ vin: control.vin, stock: control.stock }),
    );
    const detail = beaversText(
      stripInventoryRawText(body(control.code + "-newest-part.html.gz")),
    );
    expect(detail).toContain(`VIN ${control.vin}`);
    expect(detail).toContain(`Stock # ${control.stock}`);
    expect(detail).toContain(`Date Acquired ${control.date}`);
  }
});

test("physical addresses and coordinates match official geocoders and business sites", () => {
  const censusSchema = z.object({
    result: z.object({
      addressMatches: z
        .array(
          z.object({
            matchedAddress: z.string(),
            coordinates: z.object({ x: z.number(), y: z.number() }),
          }),
        )
        .min(1),
    }),
  });

  for (const code of [
    "autoworld",
    "aceautoparts",
    "bluelicktruck",
    "allstarautopart",
    "canddautopart",
  ] as const) {
    const yard = additions.find((item) => item.code === code);
    if (!yard) throw new Error(`Missing US yard ${code}`);
    const geocode = censusSchema.parse(
      JSON.parse(body(`${code}-geocode.json.gz`)),
    );
    const match = geocode.result.addressMatches[0];
    expect(match?.coordinates).toEqual({ x: yard.lng, y: yard.lat });
    expect(match?.matchedAddress).toContain(
      `${yard.state}, ${yard.postalCode}`,
    );
  }

  // Bluelick AboutUs carries a PO Box; its official site publishes the physical Louisville yard.
  const bluelick = additions.find((item) => item.code === "bluelicktruck");
  expect(body("bluelicktruck-site.html.gz")).toContain("4222 E Blue Lick Road");
  expect(body("bluelicktruck-site.html.gz")).toContain(
    bluelick?.phone ?? "missing phone",
  );

  // D & M Auto Recycling uses the official Province of British Columbia civic-number match.
  const dm = additions.find((item) => item.code === "autorecycling");
  if (!dm) throw new Error("Missing D & M Auto Recycling yard");
  const bcGeo = z
    .object({
      features: z
        .array(
          z.object({
            geometry: z.object({
              coordinates: z.tuple([z.number(), z.number()]),
            }),
            properties: z.object({
              fullAddress: z.string(),
              matchPrecision: z.literal("CIVIC_NUMBER"),
              score: z.literal(100),
            }),
          }),
        )
        .min(1),
    })
    .parse(JSON.parse(body("autorecycling-geocode.json.gz")));
  expect(bcGeo.features[0]?.properties.fullAddress).toBe(
    "1676 Shuswap Ave, Lumby, BC",
  );
  expect(bcGeo.features[0]?.geometry.coordinates).toEqual([dm.lng, dm.lat]);

  // AADCO Auto Parts uses its exact OSM shop node at 38 Hansen Rd S, Brampton ON.
  const aadco = additions.find((item) => item.code === "aadco");
  if (!aadco) throw new Error("Missing AADCO Auto Parts yard");
  const osmGeo = z
    .array(
      z.object({
        name: z.string(),
        display_name: z.string(),
        lat: z.string(),
        lon: z.string(),
        type: z.literal("car_parts"),
      }),
    )
    .min(1)
    .parse(JSON.parse(body("aadco-geocode.json.gz")));
  expect(osmGeo[0]?.name).toBe("Aadco Auto Parts");
  expect(Number(osmGeo[0]?.lat)).toBe(aadco.lat);
  expect(Number(osmGeo[0]?.lon)).toBe(aadco.lng);
});

test("committed vPIC seed covers all 2,275 resolvable missing-make VINs across the seven yards", () => {
  const newPages = additions.map((yard) =>
    parseHollanderstoresRoster(body(`${yard.code}.html.gz`), yard),
  );
  const missing = hollanderstoresMissing({ pages: newPages });
  expect(missing).toHaveLength(2_276);
  const unseeded = missing.filter(
    (vin) => !Object.hasOwn(hollanderstoresSeed, vin),
  );
  expect(unseeded).toEqual(["2BGC031657A010605"]);
});

test("domsauto is excluded because duplicate stock numbers reorder between captures", () => {
  const doms: HollanderstoresYard = {
    source: "hollanderstores",
    code: "domsauto",
    tenant: "966",
    name: "Dom's Auto Parts",
    logo: "Dom's Auto Parts",
    operator: "Dom's Auto Parts",
    address: "1604 Baseline Rd W",
    city: "Courtice",
    state: "ON",
    postalCode: "L1E 2S5",
    phone: "(905) 434-4566",
    email: null,
    lat: 43.902,
    lng: -78.795,
    websiteUrl: "https://domsauto.hollanderstores.com/",
    minimum: 1,
  };
  const opening = parseHollanderstoresRoster(
    body("domsauto-excluded.html.gz"),
    doms,
  );
  const closing = parseHollanderstoresRoster(
    body("domsauto-excluded-closing.html.gz"),
    doms,
  );
  expect(opening.total).toBe(2_167);
  expect(closing.total).toBe(2_167);
  const error = hollanderstoresCensusError(opening, closing);
  expect(error).not.toBeNull();
  expect(error).toContain("order changed");
  expect(error).toContain('stock "530965"');
  expect(error).toContain("same stock");
});

test("retained discovery-sweep fixtures match exact byte counts and SHA-256 receipts", () => {
  expect(receipts).toHaveLength(38);
  for (const receipt of receipts) {
    const raw = bytes(`discovery-sweep/${receipt.file}`);
    expect(raw.byteLength).toBe(receipt.bytes);
    expect(createHash("sha256").update(raw).digest("hex")).toBe(receipt.sha256);
  }
});
