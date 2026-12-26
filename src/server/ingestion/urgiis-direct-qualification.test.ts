import { expect, test } from "bun:test";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { UrgiisReplayArchive } from "./urgiis-replay-archive";
import { validateUrgiisSnapshot } from "./urgiis-snapshot";
import tilghmansGeocode from "./urgiis-test-fixtures/tilghmans-geocode.json";
import fitzGeocode from "./urgiis-test-fixtures/fitz-geocode.json";

const admitted = [
  {
    code: "tilghmans",
    transport: "proxy",
    accepted: 3422,
    accounting: {
      recordsProcessed: 3672,
      recordsExcluded: 0,
      recordsRejected: 250,
      duplicateVehicles: 0,
    },
    placeholderStocks: [] as readonly string[],
    state: "NJ",
  },
  {
    code: "fitz",
    transport: undefined,
    accepted: 545,
    accounting: {
      recordsProcessed: 789,
      recordsExcluded: 210,
      recordsRejected: 34,
      duplicateVehicles: 0,
    },
    placeholderStocks: ["NOF", "GFS", "BP001"] as readonly string[],
    state: "NY",
  },
] as const;

for (const proof of admitted) {
  test(`${proof.code} passes full-census admission with a one-third floor`, async () => {
    const tenant = URGIIS_TENANTS.find((t) => t.code === proof.code);
    if (!tenant) throw new Error(`Missing URG tenant ${proof.code}`);
    expect(tenant.transport).toBe(proof.transport);
    expect(tenant.skipBlankVin).toBe(false);
    expect(tenant.placeholderStocks).toEqual(proof.placeholderStocks);
    expect(tenant.minimumInventory).toBe(Math.floor(proof.accepted / 3));

    const snapshot = await UrgiisReplayArchive.assess(tenant.code, tenant);
    validateUrgiisSnapshot(snapshot, tenant);
    expect(snapshot.vehicles).toHaveLength(proof.accepted);
    expect(snapshot.accounting).toEqual(proof.accounting);
    for (const vehicle of snapshot.vehicles) {
      expect(vehicle.stateAbbr).toBe(proof.state);
      expect(vehicle.locationCode).toBe(tenant.yard.code);
      expect(vehicle.lat).toBe(tenant.yard.lat);
      expect(vehicle.lng).toBe(tenant.yard.lng);
    }
  }, 120_000);
}

test("Tilghman's yard coordinates retain the Census street-address match", () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "tilghmans");
  const match = tilghmansGeocode.result.addressMatches[0];
  if (!tenant || !match)
    throw new Error("Missing Tilghman's yard/geocode evidence");
  expect(match.matchedAddress).toBe(
    "1623 GLASSBORO RD, WILLIAMSTOWN, NJ, 08094",
  );
  expect(tenant.yard.lat).toBe(match.coordinates.y);
  expect(tenant.yard.lng).toBe(match.coordinates.x);
});

test("Fitz yard coordinates retain the ArcGIS street-address match", () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "fitz");
  const candidate = fitzGeocode.arcgis.candidates[0];
  if (!tenant || !candidate)
    throw new Error("Missing Fitz yard/geocode evidence");
  expect(candidate.address).toBe("2789 Lyons Rd, Geneva, New York, 14456");
  expect(candidate.score).toBe(100);
  expect(tenant.yard.lat).toBe(candidate.location.y);
  expect(tenant.yard.lng).toBe(candidate.location.x);
});

test("fail-closed URG candidates that violated cap, quarantine, or rejection guards stay out", () => {
  const excludedUrgids = ["CC24", "DD58", "PP06", "AA82"];
  for (const urgid of excludedUrgids) {
    expect(URGIIS_TENANTS.some((t) => t.urgid === urgid)).toBe(false);
  }
});
