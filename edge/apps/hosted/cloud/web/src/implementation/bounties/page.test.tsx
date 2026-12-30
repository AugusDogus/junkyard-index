import type { BountyBoardState } from "@junkyard-index/hosted-cloud-web/bounties";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { suggestOfferYard } from "./offer-form.tsx";
import { nextReport } from "./problem-report.tsx";
import { ShippingYardsPanel } from "./shipping-yards-panel.tsx";
import {
  BountyBoardPage,
  buildPostBountyReturnTo,
  buildPullerReturnTo,
  resolveBountyInitialFields,
  resolvePullerInitialFields,
  shouldAutoSyncConnectStatus,
  validateBountyDraft,
} from "./page.tsx";

const EMPTY_PREFILL = {
  openNew: false,
  openPuller: false,
  paidAtCheckout: false,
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
  expect(html).not.toContain("$120");
  expect(html).toContain("94 matching cars in yards");
  expect(html).toContain("closest 33 mi (Central Auto Liquidators)");
  expect(html).toContain("View cars");
  expect(html).toContain("Show 1 closest yard");
  expect(html).not.toContain('type="submit"');
});

test("auto-syncs Stripe Connect status once on page visit when signed-in puller is pending or restricted", () => {
  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: true,
      pullerPayoutStatus: "pending",
      alreadySynced: false,
    }),
  ).toBe(true);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: true,
      pullerPayoutStatus: "restricted",
      alreadySynced: false,
    }),
  ).toBe(true);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: true,
      pullerPayoutStatus: "pending",
      alreadySynced: true,
    }),
  ).toBe(false);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: true,
      pullerPayoutStatus: "enabled",
      alreadySynced: false,
    }),
  ).toBe(false);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: true,
      pullerPayoutStatus: "not_started",
      alreadySynced: false,
    }),
  ).toBe(false);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: false,
      stripeConnectLive: true,
      pullerPayoutStatus: "pending",
      alreadySynced: false,
    }),
  ).toBe(false);

  expect(
    shouldAutoSyncConnectStatus({
      signedIn: true,
      stripeConnectLive: false,
      pullerPayoutStatus: "pending",
      alreadySynced: false,
    }),
  ).toBe(false);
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

  const existingWithStaleDraft = resolvePullerInitialFields(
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
    { yard: "", city: "", state: "" },
    {
      displayName: "Guest Draft Name",
      homeZip: "99999",
      metroArea: "Other Metro",
      frequentYards: "Other Yard",
      specialties: "Other",
      canShip: true,
      emailAlertsEnabled: true,
    },
  );

  expect(existingWithStaleDraft).toEqual(existingPuller);

  const newPullerFromDraft = resolvePullerInitialFields(
    null,
    "Casey",
    { yard: "Wrench-A-Part Austin", city: "Austin", state: "TX" },
    {
      displayName: "Casey P.",
      homeZip: "78704",
      metroArea: "Austin, TX",
      frequentYards: "Wrench-A-Part Austin, LKQ",
      specialties: "Toyota 4WD",
      canShip: true,
      emailAlertsEnabled: false,
    },
  );

  expect(newPullerFromDraft.homeZip).toBe("78704");
  expect(newPullerFromDraft.frequentYards).toBe("Wrench-A-Part Austin, LKQ");
  expect(newPullerFromDraft.emailAlertsEnabled).toBe(false);
});

test("buildPostBountyReturnTo and resolveBountyInitialFields keep prefill and half-typed drafts intact", () => {
  const prefill = {
    ...EMPTY_PREFILL,
    openNew: true,
    year: "2016",
    make: "BMW",
    model: "330i",
    yard: "Pick-n-Pull Austin",
  };

  expect(buildPostBountyReturnTo(prefill)).toBe(
    "/bounties?action=post&year=2016&make=BMW&model=330i&yard=Pick-n-Pull+Austin",
  );

  const restored = resolveBountyInitialFields(prefill, {
    partName: "Adaptive LED headlight",
    partNumber: "63117419633",
    yearMin: "2016",
    yearMax: "2018",
    make: "BMW",
    model: "330i",
    trim: "M Sport",
    referenceVin: "",
    preferredYard: "Pick-n-Pull Austin",
    destinationZip: "78701",
    deliveryPreference: "ship_to_me",
    bountyDollars: "225",
    shippingDollars: "45",
    notes: "No broken tabs",
  });

  expect(restored.partName).toBe("Adaptive LED headlight");
  expect(restored.destinationZip).toBe("78701");
  expect(restored.bountyDollars).toBe("225");

  const blank = resolveBountyInitialFields(EMPTY_PREFILL);
  expect(blank.bountyDollars).toBe("");
  expect(blank.shippingDollars).toBe("");
  expect(blank.yearMin).toBe("");
  expect(blank.yearMax).toBe("");

  const fromVehicle = resolveBountyInitialFields(prefill);
  expect(fromVehicle.yearMin).toBe("2016");
  expect(fromVehicle.yearMax).toBe("2016");
  expect(fromVehicle.make).toBe("BMW");
  expect(fromVehicle.model).toBe("330i");
  expect(fromVehicle.preferredYard).toBe("Pick-n-Pull Austin");
  expect(fromVehicle.bountyDollars).toBe("");
  expect(fromVehicle.shippingDollars).toBe("");

  const pickupDraft = resolveBountyInitialFields(prefill, {
    ...blank,
    partName: "Tailgate",
    deliveryPreference: "local_pickup",
    bountyDollars: "",
    shippingDollars: "45",
  });

  expect(pickupDraft.bountyDollars).toBe("");
  expect(pickupDraft.shippingDollars).toBe("0");
});

const renderAs = (
  bounty: Partial<BountyBoardState["bounties"][number]>,
  prefill: Partial<Parameters<typeof BountyBoardPage>[0]["prefill"]> = {},
) =>
  renderToStaticMarkup(
    <BountyBoardPage
      initialState={{
        ...SAMPLE_STATE,
        stripeConnectLive: true,
        viewer: { kind: "account", displayName: "Sam P.", pullerProfile: null },
        bounties: SAMPLE_STATE.bounties.map((sample) => ({ ...sample, ...bounty })),
      }}
      prefill={{ ...EMPTY_PREFILL, ...prefill }}
    />,
  );

test("the accepted puller gets the proof form only once the buyer has paid", () => {
  for (const escrowStatus of ["unfunded", "checkout_pending"] as const) {
    const html = renderAs({ status: "claimed", isClaimedPuller: true, escrowStatus });
    expect(html).toContain("Wait until the buyer has paid");
    expect(html).not.toContain('type="file"');
  }

  const paid = renderAs({ status: "claimed", isClaimedPuller: true, escrowStatus: "funded_held" });
  expect(paid).not.toContain("Wait until the buyer has paid");
  expect(paid).toContain('type="file"');
});

test("a buyer can pay for or cancel a pulled part they have not paid for", () => {
  const unpaid = renderAs({ status: "pulled", isBuyer: true });
  expect(unpaid).toContain("Pay $135");
  expect(unpaid).toContain(">Cancel<");
  expect(unpaid).not.toContain("still has to ship it");

  const paid = renderAs({ status: "pulled", isBuyer: true, escrowStatus: "funded_held" });
  expect(paid).not.toContain("Pay $135");
  expect(paid).toContain("still has to ship it");
});

test("others see how many offers there are without seeing them", () => {
  expect(renderAs({ offerCount: 2 })).toContain("2 offers");
});

test("a paid buyer sees what happens next and can cancel for a refund until the part is pulled", () => {
  const paid = { isBuyer: true, claimedByName: "Sam P.", escrowStatus: "funded_held" } as const;

  const claimed = renderAs({ ...paid, status: "claimed" });
  expect(claimed).toContain("Sam P. can pull your part now");
  expect(claimed).toContain("Cancel and refund");

  for (const status of ["pulled", "shipped"] as const)
    expect(renderAs({ ...paid, status })).not.toContain("Cancel and refund");
});

test("a buyer back from paying is not asked to pay again while Stripe confirms", () => {
  const waiting = { status: "claimed", isBuyer: true, escrowStatus: "checkout_pending" } as const;
  const back = { highlightBountyId: "b-1", paidAtCheckout: true } as const;

  expect(renderAs(waiting)).toContain("Pay $135");
  expect(renderAs(waiting, back)).not.toContain("Pay $135");
  expect(renderAs(waiting, back)).toContain("Confirming your payment");
  expect(renderAs({ ...waiting, escrowStatus: "funded_held" }, back)).not.toContain(
    "Confirming your payment",
  );
});

test("a completed bounty tells the buyer where their payment went", () => {
  const done = { status: "completed", isBuyer: true, claimedByName: "Sam P." } as const;

  expect(renderAs({ ...done, escrowStatus: "payout_released" })).toContain("Sam P. has been paid");
  expect(renderAs({ ...done, escrowStatus: "ready_for_payout" })).toContain(
    "Your payment is ready for Sam P.",
  );
});

test("payment text never doubles the full stop after a short name", () => {
  for (const escrowStatus of ["unfunded", "funded_held"] as const)
    expect(
      renderAs({ status: "claimed", isBuyer: true, claimedByName: "Sam P.", escrowStatus }),
    ).not.toContain("P..");
});

test("the line with the buyer's city never gives the distance to a car as if it were the city's", () => {
  const [bounty] = SAMPLE_STATE.bounties;
  const [donor] = bounty?.matchingDonors ?? [];

  if (!bounty || !donor) throw new Error("the sample bounty needs a matching car");

  const cardWith = (distanceMiles: number) =>
    renderToStaticMarkup(
      <BountyBoardPage
        initialState={{ ...SAMPLE_STATE, bounties: [{ ...bounty, distanceMiles }] }}
        prefill={EMPTY_PREFILL}
      />,
    );

  expect(donor.distanceMiles).toBe(33);
  expect(cardWith(33)).toContain("closest 33 mi");
  expect(cardWith(33)).not.toContain("mi away");
  expect(cardWith(12)).toContain("about 12 mi away");
});

test("buttons name the action for guests and signed-in people alike", () => {
  const link = { highlightBountyId: "b-1", openOffer: true } as const;

  const guest = renderToStaticMarkup(
    <BountyBoardPage initialState={SAMPLE_STATE} prefill={{ ...EMPTY_PREFILL, ...link }} />,
  );

  for (const html of [guest, renderAs({})]) {
    expect(html).toContain("Post bounty");
    expect(html).toContain(">Claim<");
  }

  expect(guest).not.toMatch(/sign in to (?:claim|post|publish|save)/iu);
  // A link to the offer form never asks a guest anything by itself.
  expect(guest).not.toContain("Yard you will pull from");
  expect(renderAs({}, link)).toContain("Yard you will pull from");
});

test("a link to the offer form shows an existing offer or the buyer's own view instead", () => {
  const link = { highlightBountyId: "b-1", openOffer: true } as const;

  const offer = {
    id: "o-1",
    pullerDisplayName: "Sam P.",
    isMine: true,
    offerCents: 9000,
    shippingCents: 0,
    yardName: "Yard",
    etaDays: 2,
    message: null,
    status: "pending",
    createdAt: "2026-12-21T00:00:00.000Z",
  } as const;

  const offered = renderAs({ offers: [offer] }, link);
  expect(offered).toContain("Your offer: $90");
  expect(offered).not.toContain("Yard you will pull from");
  expect(renderAs({ isBuyer: true }, link)).not.toContain("Yard you will pull from");
});

test("the offer form suggests a matching yard the puller visits", () => {
  const donor = SAMPLE_STATE.bounties[0]?.matchingDonors[0];

  if (!donor) throw new Error("The sample bounty has a donor");

  const bounty = {
    preferredYard: "Yard the buyer likes",
    matchingDonors: [donor, { ...donor, locationName: "LKQ Newark" }],
  };

  expect(suggestOfferYard(bounty, "Somewhere, lkq newark")).toBe("LKQ Newark");
  expect(suggestOfferYard(bounty, "Somewhere")).toBe("Central Auto Liquidators");
  expect(suggestOfferYard({ preferredYard: null, matchingDonors: [] }, "Somewhere, Else")).toBe(
    "Somewhere",
  );
});

test("bounty donor list renders VIN-less matching donors keyed by opaque id without leaking ~nv1:", () => {
  const baseBounty = SAMPLE_STATE.bounties[0];

  if (!baseBounty) throw new Error("Expected sample bounty");

  const html = renderToStaticMarkup(
    <BountyBoardPage
      initialState={{
        ...SAMPLE_STATE,
        bounties: [
          {
            ...baseBounty,
            matchingDonorCount: 2,
            matchingDonors: [
              {
                id: "donor-0123456789abcdef",
                vin: null,
                year: 2003,
                make: "Ford",
                model: "Explorer",
                trim: "XLT",
                locationName: "U-Pull-It Omaha",
                locationCity: "Omaha",
                stateAbbr: "NE",
                row: "14",
                section: "SUV",
                distanceMiles: 12,
                arrivalDate: null,
                imageUrl: null,
              },
              {
                id: "donor-fedcba9876543210",
                vin: null,
                year: 2004,
                make: "Ford",
                model: "Explorer",
                trim: null,
                locationName: "U-Pull-It Omaha",
                locationCity: "Omaha",
                stateAbbr: "NE",
                row: "18",
                section: "SUV",
                distanceMiles: 12,
                arrivalDate: null,
                imageUrl: null,
              },
            ],
          },
        ],
      }}
      prefill={EMPTY_PREFILL}
    />,
  );

  expect(html).toContain("2003 Ford Explorer XLT");
  expect(html).toContain("2004 Ford Explorer");
  expect(html).not.toContain("~nv1:");
});

test("ShippingYardsPanel shows honest puller copy, yard distance/count/links, and skeleton while loading", () => {
  const withYards = renderToStaticMarkup(
    <ShippingYardsPanel
      surface="post_dialog"
      yards={[
        {
          yardName: "Tilghman's Auto Parts II",
          city: "Williamstown",
          stateAbbr: "NJ",
          source: "urgiis",
          vehicleCount: 2,
          distanceMiles: 24,
          partsHref: "https://tilghmansautoparts.com/parts/MERCEDES/C230/101/2007",
          phone: "(856) 629-6100",
        },
      ]}
      loading={false}
      hasZip={true}
      shownKey="mercedes|c230|2007|2007|08094"
    />,
  );

  expect(withYards).toContain(
    "We don&#x27;t have many pullers yet, so you may not get an offer. These yards may be able to help now.",
  );
  expect(withYards).toContain("Tilghman&#x27;s Auto Parts II");
  expect(withYards).toContain("Williamstown, NJ");
  expect(withYards).toContain("24 mi");
  expect(withYards).toContain("2 cars");
  expect(withYards).toContain("Ships parts");
  expect(withYards).toContain("Parts page");
  expect(withYards).toContain("tel:+18566296100");

  const empty = renderToStaticMarkup(
    <ShippingYardsPanel
      surface="post_dialog"
      yards={[]}
      loading={false}
      hasZip={false}
      shownKey="rare|car|1965|1965|"
    />,
  );

  expect(empty).toContain("We don&#x27;t have many pullers yet, so you may not get an offer.");
  expect(empty).not.toContain("These yards may be able to help now.");

  const loading = renderToStaticMarkup(
    <ShippingYardsPanel
      surface="post_dialog"
      yards={[]}
      loading={true}
      hasZip={false}
      shownKey="mercedes|c230|2007|2007|"
    />,
  );

  expect(loading).toContain('aria-busy="true"');
  expect(loading).not.toContain("Loading...");
});

test("buyer's open request card replaces false puller promise with honest copy and shipping yards", () => {
  const html = renderAs({
    isBuyer: true,
    offers: [],
    shippingYards: [
      {
        yardName: "Ace Auto Wreckers",
        city: "Deer Park",
        stateAbbr: "NY",
        source: "hollanderstores",
        vehicleCount: 1,
        distanceMiles: 42,
        partsHref: "https://aceautoparts.hollanderstores.com/VehicleDealerShowParts/3144/103",
        phone: "(631) 586-4500",
      },
    ],
  });

  expect(html).not.toContain("Local pullers browsing matching yards will appear here");
  expect(html).toContain(
    "No offers yet. We don&#x27;t have many pullers yet, so you may not get an offer. These yards may be able to help now.",
  );
  expect(html).toContain("Ace Auto Wreckers");
  expect(html).toContain("1 car");
  expect(html).toContain("42 mi");
  expect(html).toContain("Parts page");
  expect(html).toContain("tel:+16315864500");
});

test("validateBountyDraft surfaces every missing or invalid field in top-to-bottom order", () => {
  const validDraft = {
    partName: "Driver headlight",
    partNumber: "",
    yearMin: "2015",
    yearMax: "2018",
    make: "Ford",
    model: "F-150",
    trim: "",
    referenceVin: "",
    preferredYard: "",
    destinationZip: "78701",
    deliveryPreference: "ship_to_me" as const,
    bountyDollars: "150",
    shippingDollars: "35",
    notes: "",
  };

  expect(validateBountyDraft(validDraft)).toEqual([]);

  const emptyErrors = validateBountyDraft({
    ...validDraft,
    partName: "",
    make: "",
    model: "",
    yearMin: "",
    yearMax: "",
    destinationZip: "",
    bountyDollars: "",
    shippingDollars: "",
  });

  expect(emptyErrors.map((e) => e.field)).toEqual([
    "partName",
    "make",
    "model",
    "yearMin",
    "yearMax",
    "destinationZip",
    "bountyDollars",
    "shippingDollars",
  ]);

  expect(
    validateBountyDraft({
      ...validDraft,
      partName: "truck donor",
      yearMin: "2018",
      yearMax: "2015",
      destinationZip: "7870",
      bountyDollars: "20",
      shippingDollars: "-5",
      referenceVin: "SHORT",
    }),
  ).toEqual([
    {
      field: "partName",
      message:
        "Name one specific part instead of a whole vehicle, like a driver headlight, tailgate, or alternator.",
    },
    { field: "yearMax", message: "End year must be on or after start year." },
    { field: "destinationZip", message: "Enter a 5-digit US ZIP code." },
    { field: "bountyDollars", message: "Offer must be at least $25." },
    { field: "shippingDollars", message: "Shipping must be $0 or more." },
    {
      field: "referenceVin",
      message: "Reference VIN must be 11 to 17 letters and numbers (no I, O, or Q).",
    },
  ]);

  expect(
    validateBountyDraft({
      ...validDraft,
      deliveryPreference: "local_pickup",
      shippingDollars: "",
    }),
  ).toEqual([]);
});

test("the pay step promises a refund only while the buyer can still cancel", () => {
  const promise = "you can cancel for a full refund";
  const claimed = renderAs({ status: "claimed", isBuyer: true });
  expect(claimed).toContain(promise);
  expect(claimed).toContain("The payment page asks for your address");

  // Paying for a part that is already pulled leaves nothing to cancel.
  expect(renderAs({ status: "pulled", isBuyer: true })).not.toContain(promise);
  expect(
    renderAs({ status: "claimed", isBuyer: true, deliveryPreference: "local_pickup" }),
  ).toContain("The payment page asks for your phone number");
});

test("only a held payment can be confirmed, once the part can have arrived", () => {
  const confirms = (bounty: Parameters<typeof renderAs>[0]) =>
    /Confirm delivery|I have the part/u.exec(renderAs({ isBuyer: true, ...bounty }))?.[0];

  const held = { escrowStatus: "funded_held" } as const;
  expect(confirms({ status: "shipped", ...held })).toBe("Confirm delivery");
  expect(confirms({ status: "pulled", ...held })).toBeUndefined();
  expect(confirms({ status: "pulled", deliveryPreference: "local_pickup", ...held })).toBe(
    "I have the part",
  );

  const refunded = { status: "shipped", escrowStatus: "refunded" } as const;
  expect(confirms(refunded)).toBeUndefined();
  expect(renderAs({ isBuyer: true, ...refunded })).toContain("Your $135 was refunded");
});

test("the buyer stops seeing cars once an offer is accepted, and the puller once the part is pulled", () => {
  const shows = (bounty: Parameters<typeof renderAs>[0]) => renderAs(bounty).includes("View cars");

  expect(shows({ status: "open", isBuyer: true })).toBe(true);
  expect(shows({ status: "claimed", isBuyer: true })).toBe(false);
  expect(shows({ status: "claimed", isClaimedPuller: true })).toBe(true);
  expect(shows({ status: "pulled", isClaimedPuller: true })).toBe(false);
});

test("a shipped part shows tracking and confirming before the photo", () => {
  const html = renderAs({
    status: "shipped",
    isBuyer: true,
    escrowStatus: "funded_held",
    claimedByName: "Sam P.",
    proofPhotoUrl: "/api/inventory-photos/x",
    shippingCarrier: "UPS",
    trackingNumber: "1Z999AA10123456784",
  });

  const order = ["UPS tracking number", "Confirm delivery", "Photo from Sam P."].map((text) =>
    html.indexOf(text),
  );

  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
});

test("each side can tell us something is wrong only while we hold the payment", () => {
  const offers = (bounty: Parameters<typeof renderAs>[0]) =>
    renderAs(bounty).includes("Something is wrong");

  for (const side of [{ isBuyer: true }, { isClaimedPuller: true }]) {
    for (const status of ["claimed", "pulled", "shipped"] as const) {
      expect(offers({ ...side, status, escrowStatus: "funded_held" })).toBe(true);
      expect(offers({ ...side, status, escrowStatus: "refunded" })).toBe(false);
    }

    expect(offers({ ...side, status: "claimed", escrowStatus: "unfunded" })).toBe(false);
    expect(offers({ ...side, status: "completed", escrowStatus: "payout_released" })).toBe(false);
  }

  expect(offers({ status: "shipped", escrowStatus: "funded_held" })).toBe(false);
});

test("someone who told us sees that we have it, and what happens to the money", () => {
  const html = renderAs({
    isBuyer: true,
    status: "shipped",
    escrowStatus: "funded_held",
    problemReportedAt: "2026-12-28T00:00:00.000Z",
  });

  expect(html).toContain("You told us something is wrong");
  expect(html).toContain("as long as you do not confirm");
  expect(html).toContain("Tell us more");
  expect(html).toContain("Confirm delivery");
});

test("while the bank questions the payment, nothing promises the money to anyone", () => {
  const promise =
    /Payment held|payment is held|We hold|we hold|keep holding|stays held|send you|send your payout|Payout ready|is ready for|Release payout|Confirm delivery|I have the part|Cancel and refund/u;

  const card = (bounty: Parameters<typeof renderAs>[0]) =>
    /<article.*<\/article>/su.exec(renderAs(bounty))?.[0] ?? "";

  for (const [status, escrowStatus] of [
    ["claimed", "funded_held"],
    ["pulled", "funded_held"],
    ["shipped", "funded_held"],
    ["completed", "ready_for_payout"],
  ] as const)
    for (const deliveryPreference of ["ship_to_me", "local_pickup"] as const)
      for (const side of [{ isBuyer: true }, { isClaimedPuller: true }]) {
        const deal = { ...side, status, escrowStatus, deliveryPreference };
        const problemReportedAt = "2026-12-28T00:00:00.000Z";

        // The same deal makes a promise when nothing is wrong, so the check below means something.
        expect(card(deal)).toMatch(promise);

        const html = card({ ...deal, paymentDisputed: true, problemReportedAt });
        expect(html).toContain("Payment questioned");
        expect(html).toContain("questioned this payment");
        expect(html).not.toMatch(promise);
        expect(html).not.toContain("Delivery details");
        // "Do not pull" and "do not ship" stand above no form that does it.
        expect(html).not.toMatch(/type="file"|Submit photo|Replace the photo|Mark as shipped/u);
      }

  // After the payout, the money is with the puller whatever the bank decides.
  expect(
    renderAs({
      isClaimedPuller: true,
      status: "completed",
      escrowStatus: "payout_released",
      paymentDisputed: true,
    }),
  ).toContain("Payout released");
});

test("sending the same report again counts once, and an edited one is new", () => {
  const first = nextReport(null, "never_arrived", "No box");
  expect(nextReport(first, "never_arrived", "No box")).toBe(first);

  for (const edited of [
    nextReport(first, "never_arrived", "No box, and no answer"),
    nextReport(first, "never_arrived", undefined),
    nextReport(first, "no_answer", "No box"),
  ])
    expect(edited.requestId).not.toBe(first.requestId);
});

test("only the buyer of an open request can change it, and offers say why they cannot", () => {
  const button = "Change price or delivery";
  expect(renderAs({ isBuyer: true })).toContain(button);
  expect(renderAs({})).not.toContain(button);
  expect(renderAs({ isBuyer: true, status: "claimed" })).not.toContain(button);

  const offered = renderAs({
    isBuyer: true,
    offers: [
      {
        id: "o-1",
        pullerDisplayName: "Sam P.",
        isMine: false,
        offerCents: 10_000,
        shippingCents: 0,
        yardName: "Test Yard",
        etaDays: 2,
        message: null,
        status: "pending",
        createdAt: "2026-12-21T00:00:00.000Z",
      },
    ],
  });

  expect(offered).not.toContain(button);
  expect(offered).toContain("Offers are made on your current price and delivery");
  expect(offered).toContain("Cancel this bounty");
});

test("offers explain paying here only where paying is switched on", () => {
  const offer = {
    id: "o-1",
    pullerDisplayName: "Sam P.",
    isMine: false,
    offerCents: 10_000,
    shippingCents: 0,
    yardName: "Test Yard",
    etaDays: 2,
    message: null,
    status: "pending",
    createdAt: "2026-12-21T00:00:00.000Z",
  } as const;

  const page = (stripeConnectLive: boolean) =>
    renderToStaticMarkup(
      <BountyBoardPage
        initialState={{
          ...SAMPLE_STATE,
          stripeConnectLive,
          viewer: { kind: "account", displayName: "Rob B.", pullerProfile: null },
          bounties: SAMPLE_STATE.bounties.map((sample) => ({
            ...sample,
            isBuyer: true,
            offers: [offer],
          })),
        }}
        prefill={EMPTY_PREFILL}
      />,
    );

  expect(page(true)).toContain("we hold the money");
  expect(page(true)).toContain("Only then is your puller paid");
  expect(page(true)).toContain("Shipping included");
  expect(page(true)).toContain("Ready in about 2 days");
  expect(page(false)).not.toContain("we hold the money");
});
