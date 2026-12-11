import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { BristolDocuments, ReceiptUnavailable, runBristolCensus } from "./run.ts";
import { censusDigest } from "./archive.ts";
import { readBristolClosure } from "./closed.ts";
import { acceptCensus } from "./census.ts";
import type { Donor } from "./donor.ts";

function donor(index: number, active = true): Donor {
  const handle = "donor-vehicle-sample-" + index;
  const title = "Donor vehicle 2001 Ford F-150";
  const vin = String(index).padStart(17, "0");

  return {
    card: { handle, url: "https://alshnedauto.com/products/" + handle, title, vendor: "Ford" },
    title,
    heading: title,
    brand: "Ford",
    vin,
    jsonVin: vin,
    vinClaims: [vin],
    stock: null,
    active,
    imageUrl: null,
    fields: {},
    bytes: 1800,
  };
}

test("quarantines contradictory active and sold claims while retaining VIN presence", () => {
  const donors = Array.from({ length: 23 }, (_, i) => donor(i + 1));

  const census = Effect.runSync(
    acceptCensus([...donors, donor(1, false), donor(24, false), donor(2)], null),
  );

  expect(census.accounting).toEqual({
    recordsProcessed: 26,
    recordsRejected: 2,
    recordsExcluded: 1,
    duplicateVehicles: 1,
  });
  expect(census.vehicles).toHaveLength(22);
  expect(census.vehicles.some((v) => v.vin === donor(1).vin)).toBeFalse();
  expect(census.observedVins).toContain(donor(1).vin);
  expect(census.observedVins).not.toContain(donor(24).vin);
});

test("preserves the minimum of thirteen accepted vehicles and previous-run drift check", () => {
  const donors = Array.from({ length: 13 }, (_, i) => donor(i));
  expect(Effect.runSync(acceptCensus(donors, 26)).vehicles).toHaveLength(13);
  expect(Effect.runSync(Effect.flip(acceptCensus(donors, 27)))._tag).toBe("RejectedCensus");
  expect(Effect.runSync(Effect.flip(acceptCensus(donors.slice(1), null)))._tag).toBe(
    "RejectedCensus",
  );
});

test("an expired run rejects before reading its first receipt", () => {
  let reads = 0;

  const layer = Layer.succeed(BristolDocuments)({
    read: (_, ordinal, url) => {
      reads++;

      return Effect.fail(new ReceiptUnavailable({ ordinal, url, message: "unexpected read" }));
    },
  });

  const error = Effect.runSync(
    runBristolCensus({ id: "expired", startedAt: 0, previousAcceptedCount: null }).pipe(
      Effect.provide(layer),
      Effect.flip,
    ),
  );

  expect(error._tag).toBe("RejectedCensus");
  expect(reads).toBe(0);
});

test("publication verifies the saved closure against the latest accepted count and receipt", () => {
  const { rejections: _rejections, ...closed } = Effect.runSync(
    acceptCensus(
      Array.from({ length: 13 }, (_, i) => donor(i)),
      null,
    ),
  );

  const raw = JSON.stringify(closed);
  const digest = censusDigest(closed);
  expect(censusDigest(Effect.runSync(readBristolClosure(raw, digest, 26)))).toBe(digest);
  expect(Effect.runSync(Effect.flip(readBristolClosure(raw, digest, 27)))._tag).toBe(
    "RejectedCensus",
  );
  expect(Effect.runSync(Effect.flip(readBristolClosure(raw, "0".repeat(64), 26)))._tag).toBe(
    "RejectedCensus",
  );

  for (const changed of [
    { ...closed, yards: [] },
    { ...closed, observedVins: closed.observedVins.slice(1) },
    { ...closed, observedVins: [...closed.observedVins, ...closed.observedVins] },
    { ...closed, vehicles: [...closed.vehicles, ...closed.vehicles] },
    { ...closed, vehicles: closed.vehicles.map((v) => ({ ...v, locationCode: "other" })) },
    {
      ...closed,
      vehicles: closed.vehicles.map((v) => ({
        ...v,
        detailsUrl: "https://example.org/products/donor-vehicle-sample-1",
      })),
    },
    { ...closed, accounting: { ...closed.accounting, recordsProcessed: 12 } },
    { ...closed, incomplete: true },
  ]) {
    expect(
      Effect.runSync(
        Effect.flip(readBristolClosure(JSON.stringify(changed), censusDigest(changed), 26)),
      )._tag,
    ).toBe("RejectedCensus");
  }
});
