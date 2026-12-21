import { expect, test } from "bun:test";
import { Result, Schema } from "effect";
import {
  normalizedReferenceVin,
  PartPullRequest,
  ProWaitlist,
  PullerApplication,
} from "./demand-input.ts";
import { fieldMessage } from "./input.ts";

test("validates valid Pro waitlist, part pull request, and puller application inputs", () => {
  const pro = Schema.decodeUnknownResult(ProWaitlist)({
    email: " flipper@example.com ",
    role: "parts_flipper",
    targetPrice: "39_mo",
    topFeature: "vin_filters",
    donorFocus: "2015+ BMW and Audi headlights",
    sourcePage: "pro",
  });

  expect(Result.isSuccess(pro)).toBe(true);

  const pull = Schema.decodeUnknownResult(PartPullRequest)({
    requesterName: "Rob",
    requesterEmail: "rob@example.com",
    vehicleSummary: "2018 BMW 330i",
    partNeeded: "Driver side adaptive LED headlight assembly",
    destinationZip: "78701",
    budgetRange: "350_750",
    deliveryPreference: "ship_to_me",
    referenceVin: "wba8b9g56jnu12345",
  });

  expect(Result.isSuccess(pull)).toBe(true);
  expect(normalizedReferenceVin(" wba8b9g56jnu12345 ")).toBe("WBA8B9G56JNU12345");
  expect(normalizedReferenceVin(undefined)).toBeNull();

  const puller = Schema.decodeUnknownResult(PullerApplication)({
    name: "Sam Puller",
    email: "sam@example.com",
    homeZip: "43215",
    metroArea: "Columbus, OH",
    frequentYards: "Pick-n-Pull Columbus, Pull-A-Part Cleveland",
    canShip: true,
    specialties: "German ECUs, 4WD transfer cases",
  });

  expect(Result.isSuccess(puller)).toBe(true);
});

test("rejects malformed demand intake fields with actionable messages", () => {
  const cases = [
    [
      ProWaitlist,
      {
        email: "bad-email",
        role: "parts_flipper",
        targetPrice: "29_mo",
        topFeature: "instant_alerts",
        sourcePage: "pro",
      },
      "Invalid email address",
    ],
    [
      PartPullRequest,
      {
        requesterName: "Rob",
        requesterEmail: "rob@example.com",
        vehicleSummary: "2018 BMW 330i",
        partNeeded: "LED headlight",
        destinationZip: "7870",
        budgetRange: "150_350",
        deliveryPreference: "ship_to_me",
      },
      "ZIP code must be 5 digits",
    ],
    [
      PartPullRequest,
      {
        requesterName: "Rob",
        requesterEmail: "rob@example.com",
        vehicleSummary: "2018 BMW 330i",
        partNeeded: "LED headlight",
        destinationZip: "78701",
        budgetRange: "150_350",
        deliveryPreference: "ship_to_me",
        referenceVin: "123",
      },
      "Reference VIN must be 11 to 17 letters and numbers",
    ],
    [
      PullerApplication,
      {
        name: "Sam",
        email: "sam@example.com",
        homeZip: "43215",
        metroArea: "Columbus",
        frequentYards: "A",
        canShip: false,
      },
      "List at least one salvage yard you visit",
    ],
  ] as const;

  for (const [schema, input, expectedMessage] of cases) {
    const result = Schema.decodeUnknownResult(schema)(input);
    expect(Result.isFailure(result) && fieldMessage(result.failure)).toBe(expectedMessage);
  }
});
