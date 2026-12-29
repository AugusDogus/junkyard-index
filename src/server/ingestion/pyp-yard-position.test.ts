import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { decodePypLocations, parsePypInventoryPageHtml } from "./pyp-api";
import { transformPypVehicle } from "./pyp-transform";
import { toAlgoliaRecord } from "./types";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import locationFixture from "./pyp-test-fixtures/riverside-location.json";

const locations = new Map(
  decodePypLocations(locationFixture).map((location) => [
    location.locationCode,
    location,
  ]),
);
const pageFixture = readFileSync(
  join(import.meta.dir, "pyp-test-fixtures/riverside-page.html"),
  "utf8",
);
const vehicles = parsePypInventoryPageHtml(pageFixture, {
  storeCode: "1290",
  slug: "3760-pyrite-street",
  pageNumber: 1,
}).vehicles;
const positionedVehicle = vehicles.find(
  (vehicle) => vehicle.vin === "JHMES96644S020762",
);
if (!positionedVehicle)
  throw new Error("Riverside fixture omitted the sample VIN");

test("carries a bulk record's yard position through the snapshot and search projection", async () => {
  const canonical = transformPypVehicle(positionedVehicle, locations);
  if (!canonical) throw new Error("Riverside fixture did not transform");
  const position = { section: "LEVEL 1", row: "23", space: "5" };
  expect(canonical).toMatchObject({
    ...position,
    engine: null,
    transmission: null,
  });
  const store = IngestionSnapshotStore.memory();
  const pathname = await store.put({
    runId: "pyp-position-test",
    source: "pyp",
    chunk: { vehicles: [canonical], observedVins: [] },
  });
  const staged = await store.load(pathname);
  const now = new Date("2026-11-19");
  const saved = staged.vehicles[0];
  if (!saved) throw new Error("The snapshot lost the positioned vehicle");
  expect(toAlgoliaRecord(saved, now, null, 0, null)).toMatchObject(position);
});

test("keeps vehicles whose bulk record has no yard position", () => {
  const vehicle = vehicles.find(
    (vehicle) => vehicle.vin === "19UUA56823A028973",
  );
  if (!vehicle)
    throw new Error("Riverside fixture omitted the unpositioned VIN");
  expect(transformPypVehicle(vehicle, locations)).toMatchObject({
    vin: vehicle.vin,
    section: null,
    row: null,
    space: null,
  });
});

test.each([
  "",
  "   ",
  "N/A",
  " n/a ",
  "N.A.",
  "NA",
  "None",
  "null",
  "undefined",
  "Unknown",
  "(Unknown)",
  "TBD",
  "TBA",
  "Pending",
  "Unassigned",
  "Not Assigned",
  "Not Available",
  "Not Applicable",
  "Unavailable",
  "-",
  "--",
  "?",
  "A".repeat(41),
  "<b>23</b>",
  "https://example.com/row/23",
  "23\u0000",
  "23\n24",
])("rejects unusable yard position %j without losing the vehicle", (value) => {
  expect(
    transformPypVehicle(
      { ...positionedVehicle, section: value, row: value, space: value },
      locations,
    ),
  ).toMatchObject({
    vin: positionedVehicle.vin,
    section: null,
    row: null,
    space: null,
  });
});

test.each([
  "LEVEL 1",
  "TRUCK SUV",
  "p1",
  "A-2",
  "0",
  "12/13",
  "A & B",
  "A".repeat(40),
])("trims and retains usable yard position %j", (value) => {
  expect(
    transformPypVehicle(
      {
        ...positionedVehicle,
        section: ` ${value} `,
        row: ` ${value} `,
        space: ` ${value} `,
      },
      locations,
    ),
  ).toMatchObject({ section: value, row: value, space: value });
});
