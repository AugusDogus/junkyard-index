import { expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { BountyCommand, calculateBountyFees, canTransitionBounty, formatUsd } from "./bounties.ts";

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
