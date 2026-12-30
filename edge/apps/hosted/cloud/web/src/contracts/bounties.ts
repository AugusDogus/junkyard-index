import { Schema } from "effect";
import { hasContactDetails } from "./contact-details.ts";

export const DEFAULT_PLATFORM_FEE_BPS = 1500;

export const BountyStatus = Schema.Literals([
  "open",
  "claimed",
  "pulled",
  "shipped",
  "completed",
  "cancelled",
]);

export type BountyStatus = typeof BountyStatus.Type;

export const EscrowStatus = Schema.Literals([
  "unfunded",
  "checkout_pending",
  "funded_held",
  "ready_for_payout",
  "payout_released",
  "refunded",
]);

export type EscrowStatus = typeof EscrowStatus.Type;

export const DeliveryPreference = Schema.Literals(["ship_to_me", "local_pickup", "either"]);

export type DeliveryPreference = typeof DeliveryPreference.Type;

/** How one part gets to its buyer. */
export const DeliveryMethod = Schema.Literals(["ship", "pickup"]);

export type DeliveryMethod = typeof DeliveryMethod.Type;

/**
 * A buyer who takes either lets each offer say which it is, so accepting an offer settles it. An offer
 * that does not say is shipped: the address then also tells the two where to meet.
 */
export function deliveryMethodFor(
  preference: DeliveryPreference,
  offered: DeliveryMethod | null | undefined,
): DeliveryMethod {
  if (preference === "ship_to_me") return "ship";

  if (preference === "local_pickup") return "pickup";

  return offered ?? "ship";
}

export const OfferStatus = Schema.Literals(["pending", "accepted", "declined", "withdrawn"]);

export type OfferStatus = typeof OfferStatus.Type;

export const PayoutStatus = Schema.Literals(["not_started", "pending", "enabled", "restricted"]);

export type PayoutStatus = typeof PayoutStatus.Type;

const zip = Schema.Trim.check(
  Schema.isPattern(/^[0-9]{5}$/u, { message: "ZIP code must be 5 digits" }),
);

const uuid = Schema.String.check(Schema.isUUID(4));

/** The path a proof photo upload returns. */
export const ProofPhotoUrl = Schema.String.check(
  Schema.isPattern(/^\/api\/inventory-photos\/[a-f0-9]{64}$/u, {
    message: "Upload a proof-of-pull photo first",
  }),
);

const optionalShort = (max: number) => Schema.optional(Schema.Trim.check(Schema.isMaxLength(max)));

export const ProblemReason = Schema.Literals([
  "never_arrived",
  "wrong_or_damaged",
  "no_answer",
  "cannot_pull",
  "not_confirmed",
  "other",
]);

export type ProblemReason = typeof ProblemReason.Type;

/** What can go wrong for this person at this point. The most likely comes first. */
export function problemReasons(
  viewer: "buyer" | "puller",
  status: BountyStatus,
  delivery: DeliveryMethod,
): readonly ProblemReason[] {
  if (viewer === "buyer") {
    if (status === "shipped") return ["never_arrived", "wrong_or_damaged", "no_answer", "other"];

    return status === "pulled"
      ? ["no_answer", "wrong_or_damaged", "other"]
      : ["no_answer", "other"];
  }

  if (status === "claimed") return ["cannot_pull", "no_answer", "other"];

  return status === "shipped" || delivery === "pickup"
    ? ["not_confirmed", "no_answer", "other"]
    : ["no_answer", "other"];
}

/** Refuses contact details in text that others read before the payment is held. */
const withoutContact = (field: string, reading?: Parameters<typeof hasContactDetails>[1]) =>
  Schema.makeFilter((value: string) => !hasContactDetails(value, reading), {
    message: `Take the contact details out of the ${field}. You see each other's details once the payment is held.`,
  });

const optionalPublic = (
  max: number,
  field: string,
  reading?: Parameters<typeof hasContactDetails>[1],
) => Schema.optional(Schema.Trim.check(Schema.isMaxLength(max), withoutContact(field, reading)));

const WHOLE_VEHICLE_CORE = new Set([
  "car",
  "cars",
  "truck",
  "trucks",
  "vehicle",
  "vehicles",
  "auto",
  "automobile",
  "suv",
  "van",
  "pickup",
  "sedan",
  "coupe",
  "wagon",
  "donor",
  "donors",
  "roller",
  "chassis",
]);

const WHOLE_VEHICLE_MODIFIERS = new Set([
  "a",
  "an",
  "the",
  "any",
  "one",
  "1",
  "whole",
  "entire",
  "full",
  "complete",
  "all",
  "part",
  "parts",
  "donor",
  "donors",
  "rolling",
  "salvage",
  "junk",
  "junkyard",
  "scrap",
  "used",
  "wrecked",
  "totaled",
  "project",
  "running",
  "non",
  "bare",
  "shell",
  "pick",
  "up",
  "for",
  "as",
  "of",
  "4x4",
  "4wd",
  "awd",
  "2wd",
]);

const WHOLE_PREFIX_VEHICLE =
  /^(?:(?:a|an|the)\s+)?(?:whole|entire)\s+(?:[a-z0-9]+\s+){0,3}(?:car|cars|truck|trucks|vehicle|vehicles|auto|automobile|suv|van|pickup|donor)$/u;

export const WHOLE_VEHICLE_PART_ERROR =
  "Name one specific part instead of a whole vehicle, like a driver headlight, tailgate, or alternator.";

/** Rejects whole-vehicle requests while allowing specific parts ("truck bed", "donor wiring harness"). */
export function isWholeVehiclePartName(raw: string): boolean {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();

  if (!normalized) return false;

  const tokens = normalized.split(" ");

  if (
    tokens.some((token) => WHOLE_VEHICLE_CORE.has(token)) &&
    tokens.every((token) => WHOLE_VEHICLE_CORE.has(token) || WHOLE_VEHICLE_MODIFIERS.has(token))
  ) {
    return true;
  }

  return WHOLE_PREFIX_VEHICLE.test(normalized);
}

/** What a buyer agrees to by accepting an offer. */
const OfferTerms = Schema.Struct({
  offerCents: Schema.Int,
  shippingCents: Schema.Int,
  deliveryMethod: DeliveryMethod,
  etaDays: Schema.Int,
});

export type OfferTerms = typeof OfferTerms.Type;

export const sameOffer = (a: OfferTerms, b: OfferTerms) =>
  a.offerCents === b.offerCents &&
  a.shippingCents === b.shippingCents &&
  a.deliveryMethod === b.deliveryMethod &&
  a.etaDays === b.etaDays;

/** What a buyer offers. The same limits hold when posting a request and when changing it. */
export const BOUNTY_LIMITS = {
  minBountyCents: 2500,
  maxBountyCents: 500_000,
  maxShippingCents: 200_000,
} as const;

const BountyTerms = Schema.Struct({
  deliveryPreference: DeliveryPreference,
  bountyCents: Schema.Int.check(
    Schema.isBetween({
      minimum: BOUNTY_LIMITS.minBountyCents,
      maximum: BOUNTY_LIMITS.maxBountyCents,
    }),
  ),
  shippingCents: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: BOUNTY_LIMITS.maxShippingCents }),
  ),
});

export type BountyTerms = typeof BountyTerms.Type;

export const sameTerms = (a: BountyTerms, b: BountyTerms) =>
  a.deliveryPreference === b.deliveryPreference &&
  a.bountyCents === b.bountyCents &&
  a.shippingCents === b.shippingCents;

export const BountyCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create_bounty"),
    /** Becomes the bounty's id, so sending the same form again cannot post it twice. */
    requestId: Schema.optional(uuid),
    partName: Schema.Trim.check(
      Schema.isMinLength(3, { message: "Part name must be at least 3 characters" }),
      Schema.isMaxLength(200),
      Schema.makeFilter((value) => !isWholeVehiclePartName(value), {
        message: WHOLE_VEHICLE_PART_ERROR,
      }),
      withoutContact("part name"),
    ),
    partNumber: optionalPublic(80, "part number", { partNumber: true }),
    yearMin: Schema.Int.check(Schema.isBetween({ minimum: 1950, maximum: 2030 })),
    yearMax: Schema.Int.check(Schema.isBetween({ minimum: 1950, maximum: 2030 })),
    make: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80), withoutContact("make")),
    model: Schema.Trim.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      withoutContact("model"),
    ),
    trim: optionalPublic(80, "trim"),
    color: optionalPublic(60, "color"),
    referenceVin: Schema.optional(
      Schema.Trim.check(
        Schema.isPattern(/^[A-HJ-NPR-Z0-9]{11,17}$/iu, {
          message: "Reference VIN must be 11 to 17 letters and numbers",
        }),
      ),
    ),
    preferredYard: optionalPublic(160, "preferred yard"),
    notes: optionalPublic(1500, "notes"),
    destinationZip: zip,
    ...BountyTerms.fields,
  }).check(
    Schema.makeFilter((input) => input.yearMax >= input.yearMin, {
      message: "End year must be on or after start year",
    }),
  ),
  Schema.Struct({
    action: Schema.Literal("change_terms"),
    bountyId: uuid,
    ...BountyTerms.fields,
    /** What the buyer started from, so an old tab cannot undo a later change. */
    seenTerms: BountyTerms,
  }),
  Schema.Struct({
    action: Schema.Literal("submit_offer"),
    bountyId: uuid,
    offerCents: Schema.Int.check(Schema.isBetween({ minimum: 2500, maximum: 500_000 })),
    shippingCents: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200_000 })),
    yardName: Schema.Trim.check(
      Schema.isMinLength(2),
      Schema.isMaxLength(160),
      withoutContact("yard name"),
    ),
    etaDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
    message: optionalPublic(1000, "note to the buyer"),
    /** Counts only when the buyer takes either. */
    deliveryMethod: Schema.optional(DeliveryMethod),
    /** What the puller saw. An offer on terms the buyer has changed since is refused. */
    seenTerms: Schema.optional(BountyTerms),
  }),
  Schema.Struct({
    action: Schema.Literal("accept_offer"),
    bountyId: uuid,
    offerId: uuid,
    /**
     * What the buyer saw. A puller can edit an offer, which keeps its id. Pages opened before this was
     * asked for do not send it, and are told to refresh.
     */
    seenOffer: Schema.optional(OfferTerms),
  }),
  Schema.Struct({
    action: Schema.Literal("withdraw_offer"),
    bountyId: uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("submit_proof"),
    bountyId: uuid,
    proofPhotoUrl: ProofPhotoUrl,
    proofNotes: optionalShort(1000),
  }),
  Schema.Struct({
    action: Schema.Literal("submit_tracking"),
    bountyId: uuid,
    shippingCarrier: Schema.Trim.check(Schema.isMinLength(2), Schema.isMaxLength(60)),
    trackingNumber: Schema.Trim.check(Schema.isMinLength(4), Schema.isMaxLength(120)),
  }),
  Schema.Struct({
    action: Schema.Literal("confirm_delivery"),
    bountyId: uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("report_problem"),
    bountyId: uuid,
    /** Becomes the report's id, so sending the same form again cannot report it twice. */
    requestId: uuid,
    reason: ProblemReason,
    details: optionalShort(1000),
  }),
  Schema.Struct({
    action: Schema.Literal("cancel_bounty"),
    bountyId: uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("save_puller_profile"),
    displayName: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    homeZip: zip,
    metroArea: Schema.Trim.check(Schema.isMinLength(2), Schema.isMaxLength(120)),
    frequentYards: Schema.Trim.check(Schema.isMinLength(2), Schema.isMaxLength(500)),
    canShip: Schema.Boolean,
    emailAlertsEnabled: Schema.optional(Schema.Boolean),
    specialties: optionalShort(500),
  }),
]);

export type BountyCommand = typeof BountyCommand.Type;

export const BountyDonorMatch = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  vin: Schema.NullOr(Schema.String),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  locationName: Schema.String,
  locationCity: Schema.String,
  stateAbbr: Schema.String,
  row: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  distanceMiles: Schema.NullOr(Schema.Int),
  arrivalDate: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
});

export type BountyDonorMatch = typeof BountyDonorMatch.Type;

export const BountyShippingYard = Schema.Struct({
  yardName: Schema.String,
  city: Schema.String,
  stateAbbr: Schema.String,
  source: Schema.String,
  vehicleCount: Schema.Int,
  distanceMiles: Schema.NullOr(Schema.Int),
  partsHref: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});

export type BountyShippingYard = typeof BountyShippingYard.Type;

export const BountyOfferSummary = Schema.Struct({
  id: Schema.String,
  pullerDisplayName: Schema.String,
  isMine: Schema.Boolean,
  offerCents: Schema.Int,
  shippingCents: Schema.Int,
  yardName: Schema.String,
  etaDays: Schema.Int,
  message: Schema.NullOr(Schema.String),
  /** Absent from Account Workers released before it. */
  deliveryMethod: Schema.optionalKey(DeliveryMethod),
  status: OfferStatus,
  createdAt: Schema.String,
});

export type BountyOfferSummary = typeof BountyOfferSummary.Type;

export const BountySummary = Schema.Struct({
  id: Schema.String,
  status: BountyStatus,
  escrowStatus: EscrowStatus,
  isBuyer: Schema.Boolean,
  isClaimedPuller: Schema.Boolean,
  buyerDisplayName: Schema.String,
  partName: Schema.String,
  partNumber: Schema.NullOr(Schema.String),
  yearMin: Schema.Int,
  yearMax: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  referenceVin: Schema.NullOr(Schema.String),
  preferredYard: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  /**
   * The full ZIP goes to the buyer and the accepted puller only. Everyone else gets the city and state,
   * and "787xx" here when both are unknown.
   */
  destinationZip: Schema.String,
  destinationCity: Schema.NullOr(Schema.String),
  destinationState: Schema.NullOr(Schema.String),
  distanceMiles: Schema.NullOr(Schema.Int),
  deliveryPreference: DeliveryPreference,
  bountyCents: Schema.Int,
  shippingCents: Schema.Int,
  platformFeeBps: Schema.Int,
  platformFeeCents: Schema.Int,
  pullerPayoutCents: Schema.Int,
  claimedByName: Schema.NullOr(Schema.String),
  proofPhotoUrl: Schema.NullOr(Schema.String),
  proofNotes: Schema.NullOr(Schema.String),
  shippingCarrier: Schema.NullOr(Schema.String),
  trackingNumber: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  claimedAt: Schema.NullOr(Schema.String),
  pulledAt: Schema.NullOr(Schema.String),
  shippedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  matchingDonorCount: Schema.Int,
  matchingDonors: Schema.Array(BountyDonorMatch),
  /** Verified yards with matching vehicles that ship parts. Absent from older workers. */
  shippingYards: Schema.optionalKey(Schema.Array(BountyShippingYard)),
  /** Every live offer. Absent from Account Workers released before it. */
  offerCount: Schema.optionalKey(Schema.Int),
  /** When the viewer last told us about a problem we have not settled. Nobody sees the other's report. */
  problemReportedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The buyer's bank questioned the payment and that is not settled. Only the buyer and puller see it. */
  paymentDisputed: Schema.optionalKey(Schema.Boolean),
  /** All offers for the buyer, and only the viewer's own for anyone else. */
  offers: Schema.Array(BountyOfferSummary),
});

export type BountySummary = typeof BountySummary.Type;

export const PullerProfileSummary = Schema.Struct({
  displayName: Schema.String,
  homeZip: Schema.String,
  metroArea: Schema.String,
  stateAbbr: Schema.NullOr(Schema.String),
  frequentYards: Schema.String,
  canShip: Schema.Boolean,
  emailAlertsEnabled: Schema.optionalKey(Schema.Boolean),
  specialties: Schema.NullOr(Schema.String),
  payoutStatus: PayoutStatus,
});

export type PullerProfileSummary = typeof PullerProfileSummary.Type;

export const BountyBoardState = Schema.Struct({
  viewer: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("guest") }),
    Schema.Struct({
      kind: Schema.Literal("account"),
      displayName: Schema.String,
      pullerProfile: Schema.NullOr(PullerProfileSummary),
    }),
  ]),
  stripeConnectLive: Schema.Boolean,
  counts: Schema.Struct({
    open: Schema.Int,
    inProgress: Schema.Int,
    completed: Schema.Int,
    totalVehiclesIndexed: Schema.Int,
  }),
  bounties: Schema.Array(BountySummary),
});

export type BountyBoardState = typeof BountyBoardState.Type;

const HandoffPuller = Schema.Struct({ name: Schema.String, email: Schema.String });

/** The phone number from the payment page, or the account's email when there is none. */
const BuyerContact = Schema.Union([
  Schema.Struct({ by: Schema.Literal("phone"), phone: Schema.String }),
  Schema.Struct({ by: Schema.Literal("email"), email: Schema.String }),
]);

export type BuyerContact = typeof BuyerContact.Type;

const ShipToAddress = Schema.Struct({
  name: Schema.String,
  line1: Schema.String,
  line2: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  postalCode: Schema.String,
});

export type ShipToAddress = typeof ShipToAddress.Type;

/** What the buyer and the accepted puller see of each other while the payment is held. Both see the same. */
export const BountyHandoff = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ship"),
    shipTo: ShipToAddress,
    contact: BuyerContact,
    puller: HandoffPuller,
  }),
  /** Paid without an address, so the puller asks for it. */
  Schema.Struct({
    kind: Schema.Literal("address_missing"),
    buyerName: Schema.String,
    contact: BuyerContact,
    puller: HandoffPuller,
  }),
  Schema.Struct({
    kind: Schema.Literal("pickup"),
    buyerName: Schema.String,
    contact: BuyerContact,
    puller: HandoffPuller,
    yardName: Schema.NullOr(Schema.String),
  }),
]);

export type BountyHandoff = typeof BountyHandoff.Type;

/** Open from the held payment until the buyer confirms delivery, cancels or is refunded. */
export const isHandoffOpen = (status: BountyStatus, escrow: EscrowStatus) =>
  escrow === "funded_held" && (status === "claimed" || status === "pulled" || status === "shipped");

export interface BountyFeeBreakdown {
  readonly bountyCents: number;
  readonly shippingCents: number;
  readonly platformFeeBps: number;
  readonly platformFeeCents: number;
  readonly buyerTotalCents: number;
  readonly pullerPayoutCents: number;
}

export function calculateBountyFees(
  bountyCents: number,
  shippingCents: number,
  platformFeeBps = DEFAULT_PLATFORM_FEE_BPS,
): BountyFeeBreakdown {
  const safeBounty = Math.max(0, Math.round(bountyCents));
  const safeShipping = Math.max(0, Math.round(shippingCents));
  const safeBps = Math.max(0, Math.min(3000, Math.round(platformFeeBps)));
  const platformFeeCents = Math.round((safeBounty * safeBps) / 10_000);
  const buyerTotalCents = safeBounty + safeShipping;
  const pullerPayoutCents = safeBounty - platformFeeCents + safeShipping;

  return {
    bountyCents: safeBounty,
    shippingCents: safeShipping,
    platformFeeBps: safeBps,
    platformFeeCents,
    buyerTotalCents,
    pullerPayoutCents,
  };
}

/** The fees of what a buyer offers. Nothing is shipped for a pickup. */
export const bountyFees = (terms: BountyTerms, platformFeeBps = DEFAULT_PLATFORM_FEE_BPS) =>
  calculateBountyFees(
    terms.bountyCents,
    terms.deliveryPreference === "local_pickup" ? 0 : terms.shippingCents,
    platformFeeBps,
  );

const allowedTransitions: Readonly<Record<BountyStatus, readonly BountyStatus[]>> = {
  open: ["claimed", "cancelled"],
  claimed: ["pulled", "open", "cancelled"],
  pulled: ["shipped", "completed"],
  shipped: ["completed"],
  completed: [],
  cancelled: [],
};

export function canTransitionBounty(from: BountyStatus, to: BountyStatus): boolean {
  return allowedTransitions[from].includes(to);
}

/** The buyer has not paid yet. A pending checkout can still be paid. */
export const isUnpaid = (escrow: EscrowStatus) =>
  escrow === "unfunded" || escrow === "checkout_pending";

/** A pulled part can only be cancelled while the buyer has not paid for it. */
export const canCancelBounty = (status: BountyStatus, escrow: EscrowStatus) =>
  canTransitionBounty(status, "cancelled") || (status === "pulled" && isUnpaid(escrow));

export function formatUsd(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}
