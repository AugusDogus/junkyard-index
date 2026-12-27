import { expect, test } from "bun:test";
import { Result, Schema, SchemaIssue } from "effect";
import {
  BountyCommand,
  WHOLE_VEHICLE_PART_ERROR,
  calculateBountyFees,
  canTransitionBounty,
  formatUsd,
  isWholeVehiclePartName,
} from "./bounties.ts";

test("calculates 15% middleman platform fee and net puller payout accurately", () => {
  expect(calculateBountyFees(20_000, 3_500)).toEqual({
    bountyCents: 20_000,
    shippingCents: 3_500,
    platformFeeBps: 1500,
    platformFeeCents: 3_000,
    buyerTotalCents: 23_500,
    pullerPayoutCents: 20_500,
  });

  expect(formatUsd(20_000)).toBe("$200");
  expect(formatUsd(20_550)).toBe("$205.50");
});

test("enforces explicit bounty status transitions", () => {
  expect(canTransitionBounty("open", "claimed")).toBe(true);
  expect(canTransitionBounty("claimed", "pulled")).toBe(true);
  expect(canTransitionBounty("pulled", "shipped")).toBe(true);
  expect(canTransitionBounty("shipped", "completed")).toBe(true);
  expect(canTransitionBounty("open", "completed")).toBe(false);
  expect(canTransitionBounty("completed", "open")).toBe(false);
  expect(canTransitionBounty("cancelled", "claimed")).toBe(false);
});

test("validates create_bounty and submit_proof commands strictly", () => {
  const valid = Schema.decodeUnknownResult(BountyCommand)({
    action: "create_bounty",
    partName: "Driver side adaptive LED headlight",
    yearMin: 2016,
    yearMax: 2018,
    make: "BMW",
    model: "330i",
    destinationZip: "78701",
    deliveryPreference: "ship_to_me",
    bountyCents: 25_000,
    shippingCents: 4_000,
  });

  expect(Result.isSuccess(valid)).toBe(true);

  const invertedYears = Schema.decodeUnknownResult(BountyCommand)({
    action: "create_bounty",
    partName: "LED headlight",
    yearMin: 2020,
    yearMax: 2016,
    make: "BMW",
    model: "330i",
    destinationZip: "78701",
    deliveryPreference: "ship_to_me",
    bountyCents: 25_000,
    shippingCents: 0,
  });

  expect(Result.isFailure(invertedYears)).toBe(true);

  const badProof = Schema.decodeUnknownResult(BountyCommand)({
    action: "submit_proof",
    bountyId: "550e8400-e29b-41d4-a716-446655440000",
    proofPhotoUrl: "https://evil.example/pic.jpg",
  });

  expect(Result.isFailure(badProof)).toBe(true);
});

test("rejects whole-vehicle part names and allows specific parts", () => {
  const rejected = [
    "truck donor",
    "Truck donor",
    "whole car",
    "parts car",
    "rolling chassis",
    "car",
    "truck",
    "donor",
    "donor vehicle",
    "whole ford truck",
    "car for parts",
    "complete truck",
  ];

  const allowed = [
    "complete headlight assembly",
    "truck bed",
    "complete 5.3L engine",
    "donor wiring harness",
    "car seat",
    "driver headlight",
    "tailgate",
    "alternator",
  ];

  for (const partName of rejected) {
    expect(isWholeVehiclePartName(partName)).toBe(true);

    const decoded = Schema.decodeUnknownResult(BountyCommand)({
      action: "create_bounty",
      partName,
      yearMin: 2016,
      yearMax: 2018,
      make: "Ford",
      model: "F-150",
      destinationZip: "78701",
      deliveryPreference: "ship_to_me",
      bountyCents: 15_000,
      shippingCents: 3_500,
    });

    expect(Result.isFailure(decoded)).toBe(true);

    if (Result.isFailure(decoded)) {
      const msg = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues[0]
        ?.message;

      expect(msg).toBe(WHOLE_VEHICLE_PART_ERROR);
    }
  }

  for (const partName of allowed) {
    expect(isWholeVehiclePartName(partName)).toBe(false);

    const decoded = Schema.decodeUnknownResult(BountyCommand)({
      action: "create_bounty",
      partName,
      yearMin: 2016,
      yearMax: 2018,
      make: "Ford",
      model: "F-150",
      destinationZip: "78701",
      deliveryPreference: "ship_to_me",
      bountyCents: 15_000,
      shippingCents: 3_500,
    });

    expect(Result.isSuccess(decoded)).toBe(true);
  }
});
