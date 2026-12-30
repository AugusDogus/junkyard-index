import type { BountyBoardState, BountySummary } from "@junkyard-index/hosted-cloud-web/bounties";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { addressLines, formatPhone, HandoffDetails } from "./handoff-card.tsx";
import { BountyBoardPage } from "./page.tsx";

const PREFILL = {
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

const PAID: BountySummary = {
  id: "b-1",
  status: "pulled",
  escrowStatus: "funded_held",
  isBuyer: false,
  isClaimedPuller: true,
  buyerDisplayName: "Rob B.",
  partName: "Headlight",
  partNumber: null,
  yearMin: 2016,
  yearMax: 2018,
  make: "BMW",
  model: "330i",
  trim: null,
  color: null,
  referenceVin: null,
  preferredYard: null,
  notes: null,
  destinationZip: "78701",
  destinationCity: "Austin",
  destinationState: "TX",
  distanceMiles: null,
  deliveryPreference: "either",
  bountyCents: 19_000,
  shippingCents: 0,
  platformFeeBps: 1500,
  platformFeeCents: 2850,
  pullerPayoutCents: 16_150,
  claimedByName: "Sam P.",
  proofPhotoUrl: null,
  proofNotes: null,
  shippingCarrier: null,
  trackingNumber: null,
  createdAt: "2026-12-21T00:00:00.000Z",
  claimedAt: null,
  pulledAt: null,
  shippedAt: null,
  completedAt: null,
  matchingDonorCount: 0,
  matchingDonors: [],
  offers: [
    {
      id: "o-1",
      pullerDisplayName: "Sam P.",
      isMine: true,
      offerCents: 19_000,
      shippingCents: 0,
      yardName: "Wrench-A-Part Austin",
      etaDays: 2,
      message: null,
      deliveryMethod: "pickup",
      status: "accepted",
      createdAt: "2026-12-21T00:00:00.000Z",
    },
  ],
};

const render = (bounty: BountySummary) => {
  const state: BountyBoardState = {
    viewer: { kind: "account", displayName: "Sam P.", pullerProfile: null },
    stripeConnectLive: true,
    counts: { open: 0, inProgress: 1, completed: 0, totalVehiclesIndexed: 1 },
    bounties: [bounty],
  };

  return renderToStaticMarkup(<BountyBoardPage initialState={state} prefill={PREFILL} />);
};

const SHIP_TO = {
  name: "Rob Buyer",
  line1: "100 Test Street",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
} as const;

const PULLER = { name: "Sam P.", email: "puller@example.invalid" } as const;

test("a pickup asks for no tracking, and a shipped part does", () => {
  expect(render(PAID)).toContain("Getting the delivery details");
  expect(render(PAID)).toContain('inert=""');
  expect(render(PAID)).not.toContain("Tracking number");
  expect(render({ ...PAID, deliveryPreference: "ship_to_me" })).toContain("Tracking number");
});

test("the details are asked for only by the two people in a paid deal", () => {
  const asks = (bounty: Partial<BountySummary>) =>
    render({ ...PAID, ...bounty }).includes("Getting the delivery details");

  expect(asks({ isBuyer: true, isClaimedPuller: false })).toBe(true);
  expect(asks({ status: "shipped" })).toBe(true);
  expect(asks({ isClaimedPuller: false })).toBe(false);
  expect(asks({ status: "claimed", escrowStatus: "unfunded" })).toBe(false);
  expect(asks({ status: "completed", escrowStatus: "ready_for_payout" })).toBe(false);
  expect(asks({ status: "cancelled", escrowStatus: "refunded" })).toBe(false);
});

test("every private detail is masked in recordings and skipped by click tracking", async () => {
  const phone = { by: "phone", phone: "+15125550134" } as const;

  const handoffs = [
    { kind: "ship", shipTo: SHIP_TO, contact: phone, puller: PULLER },
    { kind: "pickup", buyerName: "Rob B.", contact: phone, puller: PULLER, yardName: null },
    {
      kind: "address_missing",
      buyerName: "Rob B.",
      contact: { by: "email", email: "buyer@example.invalid" },
      puller: PULLER,
    },
  ] as const;

  for (const handoff of handoffs)
    for (const viewer of ["buyer", "puller"] as const) {
      let unmasked = "";
      let depth = 0;

      const html = renderToStaticMarkup(
        <HandoffDetails handoff={handoff} viewer={viewer} shipped={false} />,
      );

      await new HTMLRewriter()
        .on("[data-ph-mask]", {
          element(element) {
            expect(element.getAttribute("class")).toContain("ph-no-capture");
            depth += 1;
            element.onEndTag(() => void (depth -= 1));
          },
        })
        .onDocument({
          text(chunk) {
            if (depth === 0) unmasked += chunk.text;
          },
        })
        .transform(new Response(html))
        .text();

      expect(html).toMatch(/Rob|555|@/u);
      expect(unmasked).not.toMatch(/Test Street|Rob Buyer|78701|555|@/u);
    }
});

test("the copied address reads like a label", () => {
  expect(addressLines(SHIP_TO)).toEqual(["Rob Buyer", "100 Test Street", "Austin, TX 78701"]);
  expect(addressLines({ ...SHIP_TO, line2: "Unit 4" })[2]).toBe("Unit 4");
  expect(formatPhone("+15125550134")).toBe("(512) 555-0134");
  expect(formatPhone("+442071838750")).toBe("+442071838750");
});
