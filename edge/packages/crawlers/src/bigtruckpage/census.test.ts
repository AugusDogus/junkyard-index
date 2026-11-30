import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { assessTruck } from "./assessment.ts";
import {
  BigTruckDocuments,
  initialTruckCheckpoint,
  runTruckChunk,
  TruckCheckpoint,
  TruckReceiptUnavailable,
} from "./census.ts";
import { bigtruckpageCatalogUrl, BIGTRUCKPAGE_YARD } from "./yard.ts";

const card = {
  url: bigtruckpageCatalogUrl(1) + "/1998-truck-donor-123456",
  year: "1998",
  make: "Ford",
  model: "F350",
  vin: "1FAFP000000000001",
  label: "Open donor truck: Ford F350",
  nativeTitle: "1998 Ford F350 body",
  imageUrl: null,
};

const page = { page: 1, lastPage: 1, total: 1, records: [card], fingerprint: "b".repeat(64) };

const profile = {
  name: BIGTRUCKPAGE_YARD.name,
  address: "101 E Monticello ST Strafford MO 65757",
  phone: BIGTRUCKPAGE_YARD.phone,
  catalogUrl: bigtruckpageCatalogUrl(1),
  fingerprint: "a".repeat(64),
};

test("conflicting native titles protect VIN presence and cannot create a canonical vehicle", () => {
  expect(assessTruck({ ...card, nativeTitle: "1998 Ford F250" })).toEqual({
    status: "incomplete",
    vin: card.vin,
  });
  expect(assessTruck(card)).toMatchObject({
    status: "available",
    vehicle: { vin: card.vin, stockNumber: null, detailsUrl: card.url },
  });
});

test("a resumed closing cursor must contain every page in native order", () => {
  const verify = {
    source: "bigtruckpage",
    version: 1,
    phase: "verify",
    profile,
    pages: [page],
    nextPage: 1,
  };

  expect(Schema.is(TruckCheckpoint)(verify)).toBe(true);
  expect(Schema.is(TruckCheckpoint)({ ...verify, nextPage: 2 })).toBe(false);
  expect(Schema.is(TruckCheckpoint)({ ...verify, pages: [] })).toBe(false);
  expect(Schema.is(TruckCheckpoint)({ ...verify, pages: [page, page] })).toBe(false);
});

test("starts at the seller profile and stops on a missing receipt", async () => {
  const calls: string[] = [];

  const failure = await Effect.runPromise(
    runTruckChunk({
      cursor: initialTruckCheckpoint,
      maxUnits: 2,
      previousAcceptedCount: null,
    }).pipe(
      Effect.provideService(BigTruckDocuments, {
        read: (ordinal, url) => {
          calls.push(url);

          return Effect.fail(
            new TruckReceiptUnavailable({
              ordinal,
              url,
              message: "Missing recorded HTTP response.",
            }),
          );
        },
      }),
      Effect.flip,
    ),
  );

  expect(calls).toEqual([BIGTRUCKPAGE_YARD.websiteUrl]);
  expect(failure._tag).toBe("TruckReceiptUnavailable");
});
