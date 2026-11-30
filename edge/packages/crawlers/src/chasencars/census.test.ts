import { expect, test } from "bun:test";
import { Effect } from "effect";
import { chaseSnapshot } from "./snapshot.ts";
import type { ChaseRow } from "./documents.ts";
import { runChaseCensus, ChaseDocuments, ChaseReceiptUnavailable } from "./census.ts";

function row(index: number): ChaseRow {
  return {
    year: "2005",
    make: "FORD",
    model: "FOCUS",
    engine: "",
    color: "wht",
    vin: "1FAFP000000" + String(index).padStart(6, "0"),
    stock: "STK" + String(index),
    row: "0",
    arrived: "02/29/25",
  };
}

const updated = "11/14/26";

test("protects both VINs on a conflicting stock and retains conflicting native rows", () => {
  const first = row(1);
  const second = { ...row(2), stock: first.stock };
  const census = chaseSnapshot({ updated, records: [first, second] }, null);
  expect(census.observedVins).toEqual([first.vin, second.vin]);
  expect(census.vehicles).toHaveLength(0);
  expect(census.rejected).toEqual([first, second]);
  expect(census.accounting.recordsRejected).toBe(2);
});

test("retains only consistent optional fields for duplicate VINs and enforces the previous count", () => {
  const records = Array.from({ length: 220 }, (_, i) => row(i));
  const first = row(0);

  const snapshot = chaseSnapshot(
    { updated, records: [...records, { ...first, color: "blk", arrived: "11/12/26" }] },
    441,
  );

  expect(snapshot.errors).toEqual([]);
  expect(snapshot.vehicles[0]).toMatchObject({
    color: null,
    availableDate: null,
    row: null,
    engine: null,
    stockNumber: "STK0",
    make: "Ford",
  });
  expect(snapshot.accounting).toEqual({
    recordsProcessed: 221,
    recordsRejected: 0,
    duplicateVehicles: 1,
    recordsExcluded: 0,
  });
  expect(chaseSnapshot({ updated, records }, 442).errors).toHaveLength(1);
});

test("stops on the first unavailable native control", async () => {
  const calls: number[] = [];

  const error = await Effect.runPromise(
    runChaseCensus(null).pipe(
      Effect.provideService(ChaseDocuments, {
        read: (ordinal, url) => {
          calls.push(ordinal);

          return Effect.fail(
            new ChaseReceiptUnavailable({ ordinal, url, message: "Owner receipt missing" }),
          );
        },
      }),
      Effect.flip,
    ),
  );

  expect(calls).toEqual([0]);
  expect(error._tag).toBe("ChaseReceiptUnavailable");
});
