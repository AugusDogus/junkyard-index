import { expect, test } from "bun:test";
import { Effect } from "effect";
import { centralSnapshot } from "./snapshot.ts";
import { projectCentralRoster } from "./roster.ts";
import type { CentralRecord } from "./records.ts";

const make = { label: "ACURA", path: "/used-parts/ACURA", count: 1 };
const model = { label: "ILX", path: make.path + "/ILX", count: 1 };

const record = (n: number): CentralRecord => [
  "1HGCM82633A" + String(n).padStart(6, "0"),
  "2003",
  "ACURA ILX",
  "ST" + n,
  model.path + "/ST" + n + "/2003",
  "ST" + n + "/ST" + n + "_1.jpg",
];

const listing = (records: readonly CentralRecord[]) => ({ make, model, page: { records } });

test("keeps the native stock and photo for case-only VIN duplicates with missing metadata", () => {
  const [vin, year, title, stock, url, image] = record(1);

  const r = centralSnapshot([
    listing([
      [vin.toLowerCase(), year, title, "", url, null],
      [vin, year, title, stock, url, image],
    ]),
  ]);

  expect(r.vehicles).toHaveLength(1);
  expect(r.vehicles[0]).toMatchObject({
    vin,
    make: "Acura",
    model: "ILX",
    stockNumber: stock,
    locationCode: "franklin",
    imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/dd15/images/" + image,
  });
  expect(r.accounting).toEqual({
    recordsProcessed: 2,
    recordsRejected: 0,
    duplicateVehicles: 1,
    recordsExcluded: 0,
  });
});

test("quarantines VIN and destination conflicts across model pages in either order", () => {
  const a = record(1),
    b = record(2);

  const bad: CentralRecord = [a[0], a[1], "UNKNOWN", a[3], b[4], null];

  for (const pages of [
    [listing([a, b]), listing([bad])],
    [listing([bad]), listing([a, b])],
  ]) {
    const r = centralSnapshot(pages);
    expect(r.vehicles).toEqual([]);
    expect(r.observedVins).toEqual([a[0], b[0]]);
    expect(r.conflictingVins).toEqual([a[0], b[0]]);
    expect(r.accounting.recordsRejected).toBe(3);
  }
});

test("accepts a supported pre-1981 serial with the year and stock from its own card", () => {
  const r = centralSnapshot([
    listing([["ab1234", "1970", "ACURA ILX", "ST", model.path + "/ST/1970", null]]),
  ]);

  expect(r.vehicles[0]).toMatchObject({ vin: "AB1234", year: 1970, stockNumber: "ST" });
});

test("enforces the Franklin inventory floor and both source quality ceilings", () => {
  const rows = Array.from({ length: 1985 }, (_, i) => record(i + 1));
  const project = (records: readonly CentralRecord[]) => projectCentralRoster([listing(records)]);
  expect(Effect.runSync(project(rows)).vehicles.length).toBe(1985);
  expect(Effect.runSync(Effect.flip(project(rows.slice(1)))).message).toContain("1985");
  const bad: CentralRecord = ["", "", "", "", "", null];
  expect(
    Effect.runSync(Effect.flip(project([...rows, ...Array.from({ length: 221 }, () => bad)])))
      .message,
  ).toContain("10%");
  expect(Effect.runSync(Effect.flip(project([...rows, ...rows.slice(0, 662)]))).message).toContain(
    "25%",
  );
});
