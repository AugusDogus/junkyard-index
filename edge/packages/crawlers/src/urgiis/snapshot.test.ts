import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { UrgiisRecord } from "./record.ts";
import { urgiisSnapshot } from "./snapshot.ts";
import { URGIIS_TENANTS, urgiisModelRoute } from "./tenant.ts";

const { lambert, norbs } = URGIIS_TENANTS;
const make = { path: "/parts/FORD/", label: "FORD", count: 1 };
const model = { path: "/parts/FORD/MUSTANG/", label: "MUSTANG", count: lambert.minimumInventory };

function donor(index: number): UrgiisRecord {
  const stock = "S" + index;

  return {
    stock,
    years: ["1979"],
    titles: ["FORD MUSTANG"],
    vins: ["TEST" + index],
    inquiries: [],
    destinations: [model.path + stock + "/1979"],
    image: null,
    date: null,
  };
}

const catalog = Array.from({ length: lambert.minimumInventory }, (_, index) => donor(index));

function replay(
  records: readonly UrgiisRecord[],
  arrivals: readonly UrgiisRecord[] = [],
  previous: number | null = null,
) {
  return Effect.runPromise(urgiisSnapshot(lambert, [{ make, model, records }], arrivals, previous));
}

test("publishes unique donors, drops conflicting metadata, and links arrivals to their actual listing", async () => {
  const original = donor(0);
  const arrival = donor(5_000);
  const image = lambert.photoCodes[0];
  const firstPhoto = "https://da8h1v3w8q6n5.cloudfront.net/" + image + "/images/first.jpg";
  const secondPhoto = firstPhoto.replace("first", "second");

  const snapshot = await replay(
    [...catalog.slice(1), { ...original, image: firstPhoto, date: "2025-01-01" }],
    [{ ...original, image: secondPhoto, date: "2025-01-02" }, arrival],
    (catalog.length + 1) * 2,
  );

  expect(snapshot.vehicles).toHaveLength(catalog.length + 1);
  expect(snapshot.vehicles.find((v) => v.vin === "TEST0")).toMatchObject({
    imageUrl: null,
    availableDate: null,
    detailsUrl: lambert.origin + original.destinations[0],
    stockNumber: "S0",
    locationCode: lambert.code,
  });
  expect(snapshot.vehicles.find((v) => v.vin === "TEST5000")?.detailsUrl).toBe(
    lambert.origin + lambert.arrivalsPath,
  );
  expect(snapshot.modeledVehicles).toBe(catalog.length);
  expect(snapshot.accounting).toEqual({
    recordsProcessed: catalog.length + 2,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 1,
  });
  expect(snapshot.observedVins).toEqual([]);
});

test("quarantines every linked contradictory VIN and destination, retaining their valid identities for cleanup", async () => {
  const first = donor(6000);
  const second = donor(6001);
  const third = donor(6002);

  const conflicts = [
    first,
    { ...first, vins: [...first.vins, ...second.vins] },
    second,
    { ...third, destinations: second.destinations },
    third,
  ];

  const invalid = { ...donor(6003), vins: ["19UDE2F71GA016398"] };
  const valid = { ...donor(6004), vins: ["19UDE2F70GA016398"] };
  const snapshot = await replay([...catalog, ...conflicts, invalid, valid]);
  expect(snapshot.accounting.recordsRejected).toBe(6);
  expect(snapshot.observedVins.toSorted()).toEqual(["TEST6000", "TEST6001", "TEST6002"]);
  expect(snapshot.vehicles).toHaveLength(catalog.length + 1);
  expect(snapshot.vehicles.some((v) => v.vin === "19UDE2F70GA016398")).toBe(true);
});

test("an explicitly identified foreign photo rejects the entire yard", async () => {
  await expect(
    replay([
      ...catalog,
      { ...donor(6000), image: "https://da8h1v3w8q6n5.cloudfront.net/ee91/images/123.jpg" },
    ]),
  ).rejects.toThrow("Unexpected supplier photo ee91");
});

test("Norbs excludes qualified empty part bins and assesses a bin with a VIN or photograph", async () => {
  const part = { ...donor(6000), stock: "NOF", vins: [], destinations: [] };
  const photos = "https://da8h1v3w8q6n5.cloudfront.net/ee91/images/bin.jpg";

  const records = [
    ...catalog,
    part,
    { ...part, stock: "NOR6" },
    { ...part, image: photos },
    { ...part, vins: ["TEST6000"] },
  ];

  const snapshot = await Effect.runPromise(
    urgiisSnapshot(norbs, [{ make, model, records }], [], null),
  );

  expect(snapshot.accounting).toMatchObject({ recordsExcluded: 2, recordsRejected: 2 });
  expect(snapshot.observedVins).toEqual(["TEST6000"]);
  expect(urgiisModelRoute("/parts/CHRYSLER/TOWN_-and_COUNTRY/", norbs)).toEqual({
    requestPath: "/parts/CHRYSLER/TOWN_&_COUNTRY/",
    donorPath: "/parts/CHRYSLER/TOWN_and__COUNTRY/",
  });
});

test("requires the yard floor, accepted model coverage, and at least half of the prior inventory", async () => {
  await expect(replay(catalog.slice(1))).rejects.toThrow("floor 2995");
  await expect(replay([], catalog)).rejects.toThrow("0 modeled");
  await expect(replay(catalog, [], catalog.length * 2 + 1)).rejects.toThrow(
    "fell from 5991 to 2995",
  );
});

test("rejects over ten percent rejected records or twenty-five percent duplicates", async () => {
  const invalid = { ...donor(6000), vins: [] };
  await expect(replay([...catalog, ...Array.from({ length: 333 }, () => invalid)])).rejects.toThrow(
    "333/3328 rejected",
  );
  await expect(replay(catalog, catalog.slice(0, 999))).rejects.toThrow("999 duplicates");
});

test("merges an alternate-make arrival's date into the modeled donor", async () => {
  const original = donor(0);

  const snapshot = await replay(catalog, [
    {
      ...original,
      titles: ["MERCURY MUSTANG"],
      destinations: ["/parts/MERCURY/MUSTANG/S0/1979"],
      date: "2026-12-03",
    },
  ]);

  expect(snapshot.vehicles).toHaveLength(catalog.length);
  expect(snapshot.vehicles.find((v) => v.vin === "TEST0")).toMatchObject({
    make: "Ford",
    detailsUrl: lambert.origin + original.destinations[0],
    availableDate: "2026-12-03",
  });
  expect(snapshot.accounting.duplicateVehicles).toBe(1);
  expect(snapshot.accounting.recordsRejected).toBe(0);
});
