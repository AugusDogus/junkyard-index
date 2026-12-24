import type { BountyBoardState } from "@junkyard-index/hosted-cloud-web/bounties";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BountyBoardPage, buildPullerReturnTo, resolvePullerInitialFields } from "./page.tsx";

const EMPTY_PREFILL = {
  openNew: false,
  openPuller: false,
  highlightBountyId: "",
  initialQuery: "",
  initialZip: "",
  initialRadius: "100",
  year: "",
  make: "",
  model: "",
  trim: "",
  vin: "",
  yard: "",
  city: "",
  state: "",
} as const;

const SAMPLE_STATE: BountyBoardState = {
  viewer: { kind: "guest" },
  stripeConnectLive: true,
  counts: {
    open: 1,
    inProgress: 0,
    completed: 0,
    totalVehiclesIndexed: 496733,
  },
  bounties: [
    {
      id: "b-1",
      status: "open",
      escrowStatus: "unfunded",
      isBuyer: false,
      isClaimedPuller: false,
      buyerDisplayName: "Vincent V.",
      partName: "Rear differential",
      partNumber: null,
      yearMin: 2006,
      yearMax: 2006,
      make: "Subaru",
      model: "B9 Tribeca",
      trim: null,
      color: null,
      referenceVin: null,
      preferredYard: null,
      notes: null,
      destinationZip: "07059",
      destinationCity: "Warren",
      destinationState: "NJ",
      distanceMiles: null,
      deliveryPreference: "ship_to_me",
      bountyCents: 10000,
      shippingCents: 3500,
      platformFeeBps: 1500,
      platformFeeCents: 1500,
      pullerPayoutCents: 12000,
      claimedByName: null,
      proofPhotoUrl: null,
      proofNotes: null,
      shippingCarrier: null,
      trackingNumber: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      claimedAt: null,
      pulledAt: null,
      shippedAt: null,
      completedAt: null,
      matchingDonorCount: 94,
      matchingDonors: [
        {
          vin: "4S4WX85C164400001",
          year: 2006,
          make: "Subaru",
          model: "B9 Tribeca",
          trim: "5ST-E",
          locationName: "Central Auto Liquidators",
          locationCity: "Edison",
          stateAbbr: "NJ",
          row: "12",
          section: null,
          distanceMiles: 33,
          arrivalDate: null,
          imageUrl: null,
        },
      ],
      offers: [],
    },
  ],
};

test("renders flat bounty card pricing, clear payout math, and reactive toolbar without Filter submit button", () => {
  const html = renderToStaticMarkup(
    <BountyBoardPage initialState={SAMPLE_STATE} prefill={EMPTY_PREFILL} />,
  );

  expect(html).toContain("Ship to buyer");
  expect(html).not.toContain("Ship or pickup");
  expect(html).toContain("$100");
  expect(html).toContain("+ $35 shipping");
  expect(html).toContain("Puller gets $85 + $35 shipping");
  expect(html).not.toContain("Puller net:");
  expect(html).not.toContain("$120");
  expect(html).toContain("94 matching cars in yards");
  expect(html).toContain("closest 33 mi (Central Auto Liquidators)");
  expect(html).toContain("View cars");
  expect(html).toContain("Show 1 closest yard");
  expect(html).not.toContain("bounty-price-box");
  expect(html).not.toContain("bounty-donor-item");
  expect(html).not.toContain('type="submit"');
});

test("buildPullerReturnTo preserves yard, city, and state query parameters across auth round-trip", () => {
  expect(
    buildPullerReturnTo({
      yard: "LKQ Pick Your Part Austin",
      city: "Austin",
      state: "TX",
    }),
  ).toBe("/bounties?action=become-puller&yard=LKQ+Pick+Your+Part+Austin&city=Austin&state=TX");

  expect(buildPullerReturnTo({ yard: "", city: "", state: "" })).toBe(
    "/bounties?action=become-puller",
  );
});

test("resolvePullerInitialFields prefills frequentYards and metroArea without faking Home ZIP or overwriting existing profiles", () => {
  const newPuller = resolvePullerInitialFields(null, "Casey", {
    yard: "Wrench-A-Part Austin",
    city: "Austin",
    state: "TX",
  });

  expect(newPuller).toEqual({
    displayName: "Casey",
    homeZip: "",
    metroArea: "Austin, TX",
    frequentYards: "Wrench-A-Part Austin",
    specialties: "",
    canShip: true,
    emailAlertsEnabled: true,
  });

  const existingPuller = resolvePullerInitialFields(
    {
      displayName: "Saved Puller",
      homeZip: "78704",
      metroArea: "San Antonio, TX",
      stateAbbr: "TX",
      frequentYards: "Pick-n-Pull San Antonio",
      specialties: "Honda ECUs",
      canShip: false,
      emailAlertsEnabled: false,
      payoutStatus: "enabled",
    },
    "Casey",
    {
      yard: "Wrench-A-Part Austin",
      city: "Austin",
      state: "TX",
    },
  );

  expect(existingPuller).toEqual({
    displayName: "Saved Puller",
    homeZip: "78704",
    metroArea: "San Antonio, TX",
    frequentYards: "Pick-n-Pull San Antonio",
    specialties: "Honda ECUs",
    canShip: false,
    emailAlertsEnabled: false,
  });
});
