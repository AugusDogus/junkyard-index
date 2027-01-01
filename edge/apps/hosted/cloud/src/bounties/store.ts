import {
  bountyFees,
  calculateBountyFees,
  canCancelBounty,
  canTransitionBounty,
  DeliveryMethod,
  deliveryMethodFor,
  DeliveryPreference,
  EscrowStatus,
  isUnpaid,
  sameOffer,
  sameTerms,
  type BountyBoardState,
  type BountyCommand,
  type BountyDonorMatch,
  type BountyOfferSummary,
  type BountyStatus,
  type BountySummary,
  type OfferStatus,
  type PayoutStatus,
  type PullerProfileSummary,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { milesBetween } from "@junkyard-index/inventory/distance";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { compileQueryWords } from "@junkyard-index/search/saved-search";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { publicName } from "./public-name.ts";
import { ROUGH_ERROR_MILES, roughDegrees, roughZip } from "./destination.ts";
import type { MatchedCar } from "./match-format.ts";
import { liveMatches, nearestCars, type RequestMatches } from "./request-matches.ts";
import { nearestShippingYards } from "./shipping-yards.ts";

export class BountyProblem extends Schema.TaggedError<BountyProblem>()("BountyProblem", {
  status: Schema.Literals([400, 401, 403, 404, 409, 503]),
  message: Schema.String,
}) {}

export interface BountyListFilter {
  readonly status?: "open" | "in_progress" | "completed" | "all" | undefined;
  readonly state?: string | undefined;
  readonly make?: string | undefined;
  readonly q?: string | undefined;
  readonly lat?: number | undefined;
  readonly lng?: number | undefined;
  readonly radiusMiles?: number | undefined;
  readonly mine?: boolean | undefined;
  /** Someone followed a link to this bounty, so it is listed whatever the other filters say. */
  readonly bounty?: string | undefined;
}

interface ZipGeo {
  readonly city: string | null;
  readonly stateAbbr: string | null;
  readonly lat: number;
  readonly lng: number;
}

const ZipLookupResponse = Schema.Struct({
  places: Schema.NonEmptyArray(
    Schema.Struct({
      latitude: Schema.NumberFromString.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
      longitude: Schema.NumberFromString.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
      "place name": Schema.optionalKey(Schema.String),
      "state abbreviation": Schema.optionalKey(Schema.String),
    }),
  ),
});

export type ZipGeoLookup = (zip: string) => Effect.Effect<ZipGeo | null>;

const lookupZipGeo: ZipGeoLookup = (zip) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch("https://api.zippopotam.us/us/" + zip, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        redirect: "manual",
        headers: { accept: "application/json" },
      });

      if (!response.ok) return null;

      return response.json();
    },
    catch: () => null,
  }).pipe(
    Effect.map((body) => {
      const parsed = Schema.decodeUnknownOption(ZipLookupResponse)(body);

      if (Option.isNone(parsed)) return null;
      const [place] = parsed.value.places;

      return {
        city: place["place name"]?.trim() || null,
        stateAbbr: place["state abbreviation"]?.trim().toUpperCase() || null,
        lat: place.latitude,
        lng: place.longitude,
      };
    }),
    Effect.orElseSucceed(() => null),
  );

const BountyRow = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  buyer_name: Schema.NullOr(Schema.String),
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed", "cancelled"]),
  part_name: Schema.String,
  part_number: Schema.NullOr(Schema.String),
  year_min: Schema.Int,
  year_max: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  reference_vin: Schema.NullOr(Schema.String),
  preferred_yard: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  destination_zip: Schema.String,
  destination_city: Schema.NullOr(Schema.String),
  destination_state: Schema.NullOr(Schema.String),
  destination_lat: Schema.NullOr(Schema.Number),
  destination_lng: Schema.NullOr(Schema.Number),
  delivery_preference: Schema.Literals(["ship_to_me", "local_pickup", "either"]),
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
  platform_fee_cents: Schema.Int,
  escrow_status: Schema.Literals([
    "unfunded",
    "checkout_pending",
    "funded_held",
    "ready_for_payout",
    "payout_released",
    "refunded",
  ]),
  claimed_by_user_id: Schema.NullOr(Schema.String),
  claimed_by_name: Schema.NullOr(Schema.String),
  proof_photo_url: Schema.NullOr(Schema.String),
  proof_notes: Schema.NullOr(Schema.String),
  shipping_carrier: Schema.NullOr(Schema.String),
  tracking_number: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  claimed_at: Schema.NullOr(Schema.String),
  pulled_at: Schema.NullOr(Schema.String),
  shipped_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
});

const OfferRow = Schema.Struct({
  id: Schema.String,
  bounty_id: Schema.String,
  puller_user_id: Schema.String,
  puller_name: Schema.NullOr(Schema.String),
  offer_cents: Schema.Int,
  shipping_cents: Schema.Int,
  yard_name: Schema.String,
  eta_days: Schema.Int,
  message: Schema.NullOr(Schema.String),
  delivery_method: Schema.NullOr(DeliveryMethod),
  status: Schema.Literals(["pending", "accepted", "declined", "withdrawn"]),
  created_at: Schema.String,
});

/** Nothing is sent for a pickup. Offers from before that was a rule can still ask for shipping. */
const shippingOf = (offer: typeof OfferRow.Type, preference: DeliveryPreference) =>
  deliveryMethodFor(preference, offer.delivery_method) === "pickup" ? 0 : offer.shipping_cents;

const PullerProfileRow = Schema.Struct({
  display_name: Schema.String,
  home_zip: Schema.String,
  metro_area: Schema.String,
  state_abbr: Schema.NullOr(Schema.String),
  frequent_yards: Schema.String,
  can_ship: Schema.Boolean,
  email_alerts_enabled: Schema.Boolean,
  specialties: Schema.NullOr(Schema.String),
  payout_status: Schema.Literals(["not_started", "pending", "enabled", "restricted"]),
});

const OpenProblemRow = Schema.Struct({
  bounty_id: Schema.String,
  reported_at: Schema.NullOr(Schema.String),
  disputed: Schema.Boolean,
});

const CountRow = Schema.Struct({
  open: Schema.Int,
  in_progress: Schema.Int,
  completed: Schema.Int,
  total_vehicles: Schema.Int,
});

const optionalText = (value: string | undefined): string | null => {
  const trimmed = value?.trim();

  return trimmed ? trimmed : null;
};

const normalizeVin = (value: string | undefined): string | null => {
  const trimmed = value?.trim().toUpperCase();

  return trimmed ? trimmed : null;
};

const targetOf = (row: typeof BountyRow.Type) => ({
  yearMin: row.year_min,
  yearMax: row.year_max,
  make: row.make,
  model: row.model,
});

const donorMatch = (
  car: MatchedCar,
  ref: { readonly lat: number; readonly lng: number } | null,
): BountyDonorMatch => ({
  id: VehicleKey.publicId(car.id),
  vin: car.vin === null ? null : VehicleKey.displayVin(car.vin),
  year: car.year,
  make: car.make,
  model: car.model,
  trim: car.trim,
  locationName: car.location_name,
  locationCity: car.location_city,
  stateAbbr: car.state_abbr,
  row: car.row,
  section: car.section,
  distanceMiles:
    ref && car.lat !== null && car.lng !== null
      ? Math.round(milesBetween(ref, { lat: car.lat, lng: car.lng }))
      : null,
  arrivalDate: car.arrival_date,
  imageUrl: car.image_url,
});

const readPullerProfile = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PullerProfileRow))(
    yield* sql`SELECT
        p.display_name,
        p.home_zip,
        p.metro_area,
        p.state_abbr,
        p.frequent_yards,
        p.can_ship,
        coalesce((to_jsonb(p)->>'email_alerts_enabled')::boolean, true) AS email_alerts_enabled,
        p.specialties,
        p.payout_status
      FROM bounties.puller_profile p
      WHERE p.user_id = ${userId}`,
  );

  if (!row) return null;

  const profile: PullerProfileSummary = {
    displayName: row.display_name,
    homeZip: row.home_zip,
    metroArea: row.metro_area,
    stateAbbr: row.state_abbr,
    frequentYards: row.frequent_yards,
    canShip: row.can_ship,
    emailAlertsEnabled: row.email_alerts_enabled,
    specialties: row.specialties,
    payoutStatus: row.payout_status satisfies PayoutStatus,
  };

  return profile;
});

export const listBountyBoard = Effect.fnUntraced(function* (
  filter: BountyListFilter,
  viewer: { readonly id: string; readonly displayName: string } | null,
  stripeConnectLive = false,
  matches: RequestMatches = liveMatches,
) {
  const sql = yield* SqlClient.SqlClient;
  const clauses = [];

  if (filter.status === "open" || filter.status === undefined) {
    clauses.push(sql`status = 'open'`);
  } else if (filter.status === "in_progress") {
    clauses.push(sql`status IN ('claimed', 'pulled', 'shipped')`);
  } else if (filter.status === "completed") {
    clauses.push(sql`status = 'completed'`);
  }

  const state = filter.state?.trim().toUpperCase();

  if (state && /^[A-Z]{2}$/u.test(state)) clauses.push(sql`destination_state = ${state}`);

  const make = filter.make?.trim().toLocaleLowerCase("en-US");

  if (make) clauses.push(sql`lower(make) = ${make}`);

  const q = filter.q?.trim().toLocaleLowerCase("en-US");

  if (q) {
    const like = `%${q}%`;
    const qTerms = (q.match(/[a-z0-9]+/gu) ?? []).slice(0, 20);
    const compiled = qTerms.length > 0 ? compileQueryWords(qTerms) : null;

    const likeClause = sql`(lower(part_name) LIKE ${like} OR lower(make) LIKE ${like} OR lower(model) LIKE ${like} OR lower(coalesce(part_number, '')) LIKE ${like})`;

    if (compiled && compiled.exactWords.length > 0) {
      const bountySearchDoc = sql`concat_ws(' ', part_name, make, model, coalesce(part_number, ''))`;

      if (compiled.dlUnits.length > 0) {
        const dlIndices = new Set(compiled.dlUnits.map((unit) => unit.index));
        const otherExact = compiled.exactWords.filter((_, idx) => !dlIndices.has(idx));

        const dlChecks = compiled.dlUnits.map((unit) => {
          const digitsOnly = `(${unit.digits} | -${unit.digits})`;
          const forward = `(${digitsOnly} <-> ${unit.suffix})`;
          const reverse = `(${unit.suffix} <-> ${digitsOnly})`;

          return sql`(
            to_tsvector('simple', ${bountySearchDoc}) @@ to_tsquery('simple', ${unit.joinedExact})
            OR (
              to_tsvector('simple', model) @@ to_tsquery('simple', ${forward})
              AND NOT (to_tsvector('simple', model) @@ to_tsquery('simple', ${reverse}))
            )
          )`;
        });

        const tsParts = [
          ...(otherExact.length > 0
            ? [
                sql`to_tsvector('simple', ${bountySearchDoc}) @@ to_tsquery('simple', ${otherExact.join(" & ")})`,
              ]
            : []),
          ...dlChecks,
        ];

        clauses.push(sql`(${likeClause} OR (${sql.and(tsParts)}))`);
      } else {
        clauses.push(
          sql`(${likeClause} OR to_tsvector('simple', ${bountySearchDoc}) @@ to_tsquery('simple', ${compiled.exactWords.join(" & ")}))`,
        );
      }
    } else {
      clauses.push(likeClause);
    }
  }

  if (filter.mine && viewer) {
    clauses.push(
      sql`(buyer_user_id = ${viewer.id} OR claimed_by_user_id = ${viewer.id}
        OR EXISTS (SELECT 1 FROM bounties.offer o WHERE o.bounty_id = bounties.bounty.id AND o.puller_user_id = ${viewer.id}))`,
    );
  }

  const linked = filter.bounty ?? null;
  const isLinked = sql`id = ${linked}::uuid`;

  const where = clauses.length ? sql`WHERE (${sql.and(clauses)}) OR ${isLinked}` : sql``;

  const [countsRow] = yield* Schema.decodeUnknownEffect(Schema.Array(CountRow))(
    yield* sql`SELECT
        (SELECT count(*)::int FROM bounties.bounty WHERE status = 'open') AS open,
        (SELECT count(*)::int FROM bounties.bounty WHERE status IN ('claimed', 'pulled', 'shipped')) AS in_progress,
        (SELECT count(*)::int FROM bounties.bounty WHERE status = 'completed') AS completed,
        coalesce((SELECT sum(vehicles)::int FROM search.yard_point), 0) AS total_vehicles`,
  );

  const rawRows = yield* Schema.decodeUnknownEffect(Schema.Array(BountyRow))(
    yield* sql`SELECT
        id::text AS id,
        buyer_user_id,
        (SELECT name FROM auth."user" WHERE id = buyer_user_id) AS buyer_name,
        status,
        part_name,
        part_number,
        year_min,
        year_max,
        make,
        model,
        trim,
        color,
        reference_vin,
        preferred_yard,
        notes,
        destination_zip,
        destination_city,
        destination_state,
        destination_lat,
        destination_lng,
        delivery_preference,
        bounty_cents,
        shipping_cents,
        platform_fee_bps,
        platform_fee_cents,
        escrow_status,
        claimed_by_user_id,
        (SELECT name FROM auth."user" WHERE id = claimed_by_user_id) AS claimed_by_name,
        proof_photo_url,
        proof_notes,
        shipping_carrier,
        tracking_number,
        created_at::text AS created_at,
        claimed_at::text AS claimed_at,
        pulled_at::text AS pulled_at,
        shipped_at::text AS shipped_at,
        completed_at::text AS completed_at
      FROM bounties.bounty
      ${where}
      ORDER BY ${isLinked} DESC NULLS LAST, created_at DESC
      LIMIT 40`,
  );

  const origin =
    filter.lat !== undefined && filter.lng !== undefined
      ? { lat: filter.lat, lng: filter.lng }
      : null;

  const ids = rawRows.map((row) => row.id);

  const offerRows = ids.length
    ? yield* Schema.decodeUnknownEffect(Schema.Array(OfferRow))(
        yield* sql`SELECT
            id::text AS id,
            bounty_id::text AS bounty_id,
            puller_user_id,
            (SELECT name FROM auth."user" WHERE id = puller_user_id) AS puller_name,
            offer_cents,
            shipping_cents,
            yard_name,
            eta_days,
            message,
            to_jsonb(offer)->>'delivery_method' AS delivery_method,
            status,
            created_at::text AS created_at
          FROM bounties.offer
          WHERE bounty_id::text IN ${sql.in(ids)}
            AND status IN ('pending', 'accepted')
          ORDER BY created_at ASC`,
      )
    : [];

  const preferences = new Map(rawRows.map((row) => [row.id, row.delivery_preference]));

  // The board stays up when this fails. The buyer and puller then only miss the notes about a problem.
  const openProblems =
    viewer && ids.length
      ? yield* sql`SELECT bounty_id::text AS bounty_id,
            (max(created_at) FILTER (WHERE reporter_user_id = ${viewer.id}))::text AS reported_at,
            bool_or(source = 'dispute') AS disputed
          FROM bounties.problem
          WHERE (reporter_user_id = ${viewer.id} OR source = 'dispute') AND resolved_at IS NULL
            AND bounty_id::text IN ${sql.in(ids)}
          GROUP BY bounty_id`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(OpenProblemRow))),
          Effect.catch((error) =>
            Effect.logWarning("Bounty problem reports could not be read", { tag: error._tag }).pipe(
              Effect.as([]),
            ),
          ),
        )
      : [];

  const problemOf = new Map(openProblems.map((row) => [row.bounty_id, row]));

  const offersByBounty = new Map<string, BountyOfferSummary[]>();

  for (const offer of offerRows) {
    const list = offersByBounty.get(offer.bounty_id) ?? [];
    list.push({
      id: offer.id,
      pullerDisplayName: publicName(offer.puller_name, "Puller"),
      isMine: viewer?.id === offer.puller_user_id,
      offerCents: offer.offer_cents,
      shippingCents: shippingOf(offer, preferences.get(offer.bounty_id) ?? "either"),
      yardName: offer.yard_name,
      etaDays: offer.eta_days,
      message: offer.message,
      deliveryMethod: deliveryMethodFor(
        preferences.get(offer.bounty_id) ?? "either",
        offer.delivery_method,
      ),
      status: offer.status satisfies OfferStatus,
      createdAt: offer.created_at,
    });
    offersByBounty.set(offer.bounty_id, list);
  }

  const enriched = yield* Effect.forEach(
    rawRows,
    (row) =>
      Effect.gen(function* () {
        const offers = offersByBounty.get(row.id) ?? [];
        const isBuyer = viewer?.id === row.buyer_user_id;
        const isClaimedPuller = viewer !== null && viewer.id === row.claimed_by_user_id;
        const isParty = isBuyer || isClaimedPuller;
        const lat = isParty ? row.destination_lat : roughDegrees(row.destination_lat);
        const lng = isParty ? row.destination_lng : roughDegrees(row.destination_lng);
        const destination = lat !== null && lng !== null ? { lat, lng } : null;
        // Sorting cars by distance to the destination would give it away.
        const refPoint = origin ?? (isParty ? destination : null);
        const target = targetOf(row);
        const { count, newest } = yield* matches.newest(target);

        const cars =
          refPoint && count > 0 ? nearestCars(yield* matches.places(target), refPoint) : newest;

        const donors = cars.map((car) => donorMatch(car, refPoint));

        const shippingYards =
          row.status === "open" && isBuyer && offers.length === 0 && count > 0
            ? yield* matches.shipping(target).pipe(
                Effect.map((shipping) => nearestShippingYards(shipping, refPoint)),
                Effect.orElseSucceed(() => []),
              )
            : [];

        const fees = calculateBountyFees(
          row.bounty_cents,
          row.shipping_cents,
          row.platform_fee_bps,
        );

        const destMiles =
          origin && destination ? Math.round(milesBetween(origin, destination)) : null;

        const closestDonorMiles = donors[0]?.distanceMiles ?? null;

        if (origin && filter.radiusMiles !== undefined && row.id !== linked) {
          const reach = filter.radiusMiles + (isParty ? 0 : ROUGH_ERROR_MILES);
          const destInRange = destMiles !== null && destMiles <= reach;

          const donorInRange =
            closestDonorMiles !== null && closestDonorMiles <= filter.radiusMiles;

          if (!destInRange && !donorInRange) return null;
        }

        const miles =
          destMiles !== null && closestDonorMiles !== null
            ? Math.min(destMiles, closestDonorMiles)
            : (closestDonorMiles ?? destMiles);

        const summary: BountySummary = {
          id: row.id,
          status: row.status satisfies BountyStatus,
          escrowStatus: row.escrow_status satisfies EscrowStatus,
          isBuyer,
          isClaimedPuller,
          buyerDisplayName: publicName(row.buyer_name, "Buyer"),
          partName: row.part_name,
          partNumber: row.part_number,
          yearMin: row.year_min,
          yearMax: row.year_max,
          make: row.make,
          model: row.model,
          trim: row.trim,
          color: row.color,
          referenceVin: row.reference_vin,
          preferredYard: row.preferred_yard,
          notes: row.notes,
          destinationZip: isParty
            ? row.destination_zip
            : row.destination_city === null && row.destination_state === null
              ? roughZip(row.destination_zip)
              : "",
          destinationCity: row.destination_city,
          destinationState: row.destination_state,
          distanceMiles: miles,
          deliveryPreference: row.delivery_preference satisfies DeliveryPreference,
          bountyCents: row.bounty_cents,
          shippingCents: row.shipping_cents,
          platformFeeBps: row.platform_fee_bps,
          platformFeeCents: row.platform_fee_cents,
          pullerPayoutCents: fees.pullerPayoutCents,
          claimedByName:
            row.claimed_by_user_id === null ? null : publicName(row.claimed_by_name, "Puller"),
          proofPhotoUrl: isParty ? row.proof_photo_url : null,
          proofNotes: isParty ? row.proof_notes : null,
          shippingCarrier: isParty ? row.shipping_carrier : null,
          trackingNumber: isParty ? row.tracking_number : null,
          createdAt: row.created_at,
          claimedAt: row.claimed_at,
          pulledAt: row.pulled_at,
          shippedAt: row.shipped_at,
          completedAt: row.completed_at,
          matchingDonorCount: count,
          matchingDonors: donors,
          shippingYards,
          offerCount: offers.length,
          problemReportedAt: problemOf.get(row.id)?.reported_at ?? null,
          paymentDisputed: isParty && (problemOf.get(row.id)?.disputed ?? false),
          offers: isBuyer ? offers : offers.filter((offer) => offer.isMine),
        };

        return summary;
      }),
    { concurrency: 4 },
  );

  const bounties = enriched.filter((item): item is BountySummary => item !== null);

  const pullerProfile = viewer ? yield* readPullerProfile(viewer.id) : null;

  const statePayload: BountyBoardState = {
    viewer: viewer
      ? { kind: "account", displayName: viewer.displayName, pullerProfile }
      : { kind: "guest" },
    stripeConnectLive,
    counts: {
      open: countsRow?.open ?? 0,
      inProgress: countsRow?.in_progress ?? 0,
      completed: countsRow?.completed ?? 0,
      totalVehiclesIndexed: countsRow?.total_vehicles ?? 0,
    },
    bounties,
  };

  return statePayload;
});

const LockedBounty = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  claimed_by_user_id: Schema.NullOr(Schema.String),
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed", "cancelled"]),
  escrow_status: EscrowStatus,
  part_name: Schema.String,
  make: Schema.String,
  model: Schema.String,
  delivery_preference: DeliveryPreference,
  bounty_cents: Schema.Int,
  shipping_cents: Schema.Int,
  platform_fee_bps: Schema.Int,
});

export const canUploadProofPhoto = Effect.fnUntraced(function* (userId: string, bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ allowed: Schema.Boolean })),
  )(
    yield* sql`SELECT (claimed_by_user_id = ${userId} AND status IN ('claimed', 'pulled')
        AND escrow_status = 'funded_held') AS allowed
      FROM bounties.bounty
      WHERE id = ${bountyId}::uuid`,
  );

  return row?.allowed === true;
});

/** Every request can email up to 50 pullers. Far above what buyers do, and too low to flood anyone. */
const POSTING_LIMITS = { open: 5, perDay: 10 } as const;

const PostedRow = Schema.Struct({
  repeated: Schema.Boolean,
  open: Schema.Int,
  today: Schema.Int,
});

/**
 * Refuses a request over the limits. Cancelled ones count for the day, or cancelling would get around it.
 * Runs in the transaction that saves the request: the lock makes posts at the same moment take turns.
 */
const checkPostingLimits = Effect.fnUntraced(function* (userId: string, requestId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bounty-post:${userId}`}, 0))`;

  const [posted] = yield* Schema.decodeUnknownEffect(Schema.Tuple([PostedRow]))(
    yield* sql`SELECT
        coalesce(bool_or(id = ${requestId}::uuid), false) AS repeated,
        count(*) FILTER (WHERE status = 'open')::int AS open,
        count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS today
      FROM bounties.bounty
      WHERE buyer_user_id = ${userId}`,
  );

  // The same form sent again is not another request.
  if (posted.repeated) return;

  // First, because cancelling a request would not help someone who is at both limits.
  if (posted.today >= POSTING_LIMITS.perDay)
    return yield* new BountyProblem({
      status: 409,
      message: `This was not posted. You can post ${POSTING_LIMITS.perDay} requests in 24 hours. Your text is kept on this device, so try again later.`,
    });

  if (posted.open >= POSTING_LIMITS.open)
    return yield* new BountyProblem({
      status: 409,
      message: `This was not posted. You can have ${POSTING_LIMITS.open} open requests at once. Cancel one you no longer need, then post this one.`,
    });
});

/** Everything but a report, which changes nothing about the deal, and new terms, see `changeTerms`. */
export type DealCommand = Exclude<
  BountyCommand,
  { readonly action: "report_problem" | "change_terms" }
>;

export const mutateBounty = Effect.fnUntraced(function* (
  userId: string,
  displayName: string,
  command: DealCommand,
  resolveZip: ZipGeoLookup = lookupZipGeo,
) {
  const sql = yield* SqlClient.SqlClient;

  if (command.action === "save_puller_profile") {
    const geo = yield* resolveZip(command.homeZip);
    const emailAlertsEnabled = command.emailAlertsEnabled ?? true;

    yield* sql`INSERT INTO bounties.puller_profile
      (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship, email_alerts_enabled, specialties)
      VALUES (
        ${userId}, ${command.displayName}, ${command.homeZip}, ${command.metroArea},
        ${geo?.stateAbbr ?? null}, ${geo?.lat ?? null}, ${geo?.lng ?? null},
        ${command.frequentYards}, ${command.canShip}, ${emailAlertsEnabled}, ${optionalText(command.specialties)}
      )
      ON CONFLICT (user_id) DO UPDATE SET
        display_name = excluded.display_name,
        home_zip = excluded.home_zip,
        metro_area = excluded.metro_area,
        state_abbr = excluded.state_abbr,
        lat = excluded.lat,
        lng = excluded.lng,
        frequent_yards = excluded.frequent_yards,
        can_ship = excluded.can_ship,
        email_alerts_enabled = excluded.email_alerts_enabled,
        specialties = excluded.specialties,
        updated_at = now()`.pipe(
      Effect.catch(
        () =>
          sql`INSERT INTO bounties.puller_profile
          (user_id, display_name, home_zip, metro_area, state_abbr, lat, lng, frequent_yards, can_ship, specialties)
          VALUES (
            ${userId}, ${command.displayName}, ${command.homeZip}, ${command.metroArea},
            ${geo?.stateAbbr ?? null}, ${geo?.lat ?? null}, ${geo?.lng ?? null},
            ${command.frequentYards}, ${command.canShip}, ${optionalText(command.specialties)}
          )
          ON CONFLICT (user_id) DO UPDATE SET
            display_name = excluded.display_name,
            home_zip = excluded.home_zip,
            metro_area = excluded.metro_area,
            state_abbr = excluded.state_abbr,
            lat = excluded.lat,
            lng = excluded.lng,
            frequent_yards = excluded.frequent_yards,
            can_ship = excluded.can_ship,
            specialties = excluded.specialties,
            updated_at = now()`,
      ),
      Effect.mapError(
        () => new BountyProblem({ status: 503, message: "Could not save puller profile." }),
      ),
    );

    return {
      id: userId,
      action: command.action,
      status: "profile_saved",
      notifyUserId: null,
      notifySubject: null,
      notifyText: null,
    };
  }

  if (command.action === "create_bounty") {
    const requestId = command.requestId ?? crypto.randomUUID();
    const geo = yield* resolveZip(command.destinationZip);

    const fees = bountyFees(command);

    const [created] = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* checkPostingLimits(userId, requestId);

          return yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ id: Schema.String })),
          )(
            yield* sql`INSERT INTO bounties.bounty (
        id, buyer_user_id, buyer_display_name, part_name, part_number,
        year_min, year_max, make, model, trim, color, reference_vin, preferred_yard, notes,
        destination_zip, destination_city, destination_state, destination_lat, destination_lng,
        delivery_preference, bounty_cents, shipping_cents, platform_fee_bps, platform_fee_cents
      ) VALUES (
        ${requestId}::uuid, ${userId}, ${displayName}, ${command.partName}, ${optionalText(command.partNumber)},
        ${command.yearMin}, ${command.yearMax}, ${command.make}, ${command.model},
        ${optionalText(command.trim)}, ${optionalText(command.color)},
        ${normalizeVin(command.referenceVin)}, ${optionalText(command.preferredYard)},
        ${optionalText(command.notes)},
        ${command.destinationZip}, ${geo?.city ?? null}, ${geo?.stateAbbr ?? null},
        ${geo?.lat ?? null}, ${geo?.lng ?? null},
        ${command.deliveryPreference}, ${fees.bountyCents}, ${fees.shippingCents},
        ${fees.platformFeeBps}, ${fees.platformFeeCents}
      ) ON CONFLICT (id) DO NOTHING
      RETURNING id::text AS id`,
          );
        }),
      )
      .pipe(
        Effect.catchTag(["SqlError", "SchemaError"], () =>
          Effect.fail(
            new BountyProblem({ status: 503, message: "Could not save bounty right now." }),
          ),
        ),
      );

    if (!created) {
      // The same form arrived before. Only its own buyer is told it worked.
      const own =
        yield* sql`SELECT 1 FROM bounties.bounty WHERE id = ${requestId}::uuid AND buyer_user_id = ${userId}`.pipe(
          Effect.mapError(
            () => new BountyProblem({ status: 503, message: "Could not save bounty right now." }),
          ),
        );

      if (own.length === 0)
        return yield* new BountyProblem({
          status: 409,
          message: "This bounty could not be posted. Submit the form again.",
        });
    }

    return {
      id: requestId,
      action: command.action,
      status: "open",
      notifyUserId: null,
      notifySubject: null,
      notifyText: null,
    };
  }

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [bounty] = yield* Schema.decodeUnknownEffect(Schema.Array(LockedBounty))(
          yield* sql`SELECT id::text AS id, buyer_user_id, claimed_by_user_id, status, escrow_status,
            part_name, make, model, delivery_preference, bounty_cents, shipping_cents,
            platform_fee_bps
          FROM bounties.bounty
          WHERE id = ${command.bountyId}::uuid
          FOR UPDATE`,
        ).pipe(
          Effect.mapError(
            () => new BountyProblem({ status: 503, message: "Could not load bounty." }),
          ),
        );

        if (!bounty) return yield* new BountyProblem({ status: 404, message: "Bounty not found." });

        if (command.action === "submit_offer") {
          if (bounty.status !== "open")
            return yield* new BountyProblem({
              status: 409,
              message: "This bounty is no longer accepting offers.",
            });

          if (bounty.buyer_user_id === userId)
            return yield* new BountyProblem({
              status: 403,
              message: "You cannot submit a puller offer on your own bounty.",
            });

          const terms = {
            deliveryPreference: bounty.delivery_preference,
            bountyCents: bounty.bounty_cents,
            shippingCents: bounty.shipping_cents,
          };

          if (command.seenTerms && !sameTerms(command.seenTerms, terms))
            return yield* new BountyProblem({
              status: 409,
              message:
                "The buyer just changed this request, so your offer was not sent. Check the new terms, then send it.",
            });

          const deliveryMethod = deliveryMethodFor(
            bounty.delivery_preference,
            command.deliveryMethod,
          );

          if (deliveryMethod === "pickup" && command.shippingCents > 0)
            return yield* new BountyProblem({
              status: 400,
              message: "The buyer picks this part up, so set shipping to $0.",
            });

          yield* sql`INSERT INTO bounties.offer (
            bounty_id, puller_user_id, puller_display_name,
            offer_cents, shipping_cents, yard_name, eta_days, message, delivery_method, status
          ) VALUES (
            ${bounty.id}::uuid, ${userId}, ${displayName},
            ${command.offerCents}, ${command.shippingCents}, ${command.yardName},
            ${command.etaDays}, ${optionalText(command.message)}, ${deliveryMethod}, 'pending'
          )
          ON CONFLICT (bounty_id, puller_user_id) DO UPDATE SET
            puller_display_name = excluded.puller_display_name,
            offer_cents = excluded.offer_cents,
            shipping_cents = excluded.shipping_cents,
            yard_name = excluded.yard_name,
            eta_days = excluded.eta_days,
            message = excluded.message,
            delivery_method = excluded.delivery_method,
            status = 'pending',
            created_at = now()`;

          return {
            id: bounty.id,
            action: command.action,
            status: "open",
            notifyUserId: bounty.buyer_user_id,
            notifySubject: `New puller offer on your ${bounty.make} ${bounty.model} bounty`,
            notifyText: `${displayName} offered to pull ${bounty.part_name} from ${command.yardName} in ${command.etaDays} day(s). Open https://junkyardindex.com/bounties?bounty=${bounty.id} to review and accept.`,
          };
        }

        if (command.action === "withdraw_offer") {
          yield* sql`UPDATE bounties.offer
          SET status = 'withdrawn'
          WHERE bounty_id = ${bounty.id}::uuid AND puller_user_id = ${userId} AND status = 'pending'`;

          return {
            id: bounty.id,
            action: command.action,
            status: bounty.status,
            notifyUserId: null,
            notifySubject: null,
            notifyText: null,
          };
        }

        if (command.action === "accept_offer") {
          if (bounty.buyer_user_id !== userId)
            return yield* new BountyProblem({
              status: 403,
              message: "Only the buyer who posted this bounty can accept an offer.",
            });

          if (!canTransitionBounty(bounty.status, "claimed"))
            return yield* new BountyProblem({
              status: 409,
              message: "This bounty has already been claimed or closed.",
            });

          const [offer] = yield* Schema.decodeUnknownEffect(Schema.Array(OfferRow))(
            yield* sql`SELECT id::text AS id, bounty_id::text AS bounty_id, puller_user_id,
              (SELECT name FROM auth."user" WHERE id = puller_user_id) AS puller_name,
              offer_cents, shipping_cents, yard_name, eta_days,
              message, to_jsonb(offer)->>'delivery_method' AS delivery_method, status,
              created_at::text AS created_at
            FROM bounties.offer
            WHERE id = ${command.offerId}::uuid AND bounty_id = ${bounty.id}::uuid AND status = 'pending'
            FOR UPDATE`,
          ).pipe(
            Effect.mapError(
              () => new BountyProblem({ status: 503, message: "Could not load puller offer." }),
            ),
          );

          if (!offer)
            return yield* new BountyProblem({
              status: 404,
              message: "Puller offer is no longer available.",
            });

          if (!command.seenOffer)
            return yield* new BountyProblem({
              status: 409,
              message:
                "Nothing was accepted, because this page is out of date. Refresh it, check the offer, then accept it.",
            });

          const terms = {
            offerCents: offer.offer_cents,
            shippingCents: shippingOf(offer, bounty.delivery_preference),
            deliveryMethod: deliveryMethodFor(bounty.delivery_preference, offer.delivery_method),
            etaDays: offer.eta_days,
          };

          if (!sameOffer(command.seenOffer, terms))
            return yield* new BountyProblem({
              status: 409,
              message:
                "The puller just changed this offer, so nothing was accepted. Check the new terms, then accept it.",
            });

          const fees = calculateBountyFees(
            terms.offerCents,
            terms.shippingCents,
            bounty.platform_fee_bps,
          );

          yield* sql`UPDATE bounties.offer SET status = 'accepted' WHERE id = ${offer.id}::uuid`;
          yield* sql`UPDATE bounties.offer SET status = 'declined'
          WHERE bounty_id = ${bounty.id}::uuid AND id <> ${offer.id}::uuid AND status = 'pending'`;

          yield* sql`UPDATE bounties.bounty
          SET status = 'claimed',
              bounty_cents = ${fees.bountyCents},
              shipping_cents = ${fees.shippingCents},
              platform_fee_cents = ${fees.platformFeeCents},
              claimed_by_user_id = ${offer.puller_user_id},
              claimed_by_name = ${publicName(offer.puller_name, "Puller")},
              accepted_offer_id = ${offer.id}::uuid,
              claimed_at = now(),
              updated_at = now()
          WHERE id = ${bounty.id}::uuid`;

          return {
            id: bounty.id,
            action: command.action,
            status: "claimed",
            notifyUserId: offer.puller_user_id,
            notifySubject: `Your pull offer was accepted: ${bounty.part_name}`,
            notifyText: `Your offer for ${bounty.make} ${bounty.model} (${bounty.part_name}) was accepted. Wait for the buyer to pay before you pull the part. We will tell you when the payment is held, and then you can upload your proof-of-pull photo at https://junkyardindex.com/bounties?bounty=${bounty.id}`,
          };
        }

        if (command.action === "submit_proof") {
          if (bounty.claimed_by_user_id !== userId)
            return yield* new BountyProblem({
              status: 403,
              message: "Only the assigned puller can submit proof of pull.",
            });

          if (bounty.status !== "claimed" && bounty.status !== "pulled")
            return yield* new BountyProblem({
              status: 409,
              message: "Proof of pull can only be submitted on a claimed bounty.",
            });

          if (bounty.escrow_status !== "funded_held")
            return yield* new BountyProblem({
              status: 409,
              message:
                "Wait until the buyer has paid before you pull this part. We will tell you when the payment is held.",
            });

          yield* sql`UPDATE bounties.bounty
          SET status = 'pulled',
              proof_photo_url = ${command.proofPhotoUrl},
              proof_notes = ${optionalText(command.proofNotes)},
              pulled_at = coalesce(pulled_at, now()),
              updated_at = now()
          WHERE id = ${bounty.id}::uuid`;

          return {
            id: bounty.id,
            action: command.action,
            status: "pulled",
            notifyUserId: bounty.buyer_user_id,
            notifySubject: `Proof of pull uploaded: ${bounty.part_name}`,
            notifyText: `${displayName} uploaded a proof-of-pull photo for your ${bounty.make} ${bounty.model} part. View it at https://junkyardindex.com/bounties?bounty=${bounty.id}`,
          };
        }

        if (command.action === "submit_tracking") {
          if (bounty.claimed_by_user_id !== userId)
            return yield* new BountyProblem({
              status: 403,
              message: "Only the assigned puller can submit tracking.",
            });

          if (!canTransitionBounty(bounty.status, "shipped"))
            return yield* new BountyProblem({
              status: 409,
              message: "Upload proof of pull before submitting shipping tracking.",
            });

          if (isUnpaid(bounty.escrow_status))
            return yield* new BountyProblem({
              status: 409,
              message: "Wait until the buyer has paid before you ship this part.",
            });

          yield* sql`UPDATE bounties.bounty
          SET status = 'shipped',
              shipping_carrier = ${command.shippingCarrier},
              tracking_number = ${command.trackingNumber},
              shipped_at = now(),
              updated_at = now()
          WHERE id = ${bounty.id}::uuid`;

          return {
            id: bounty.id,
            action: command.action,
            status: "shipped",
            notifyUserId: bounty.buyer_user_id,
            notifySubject: `Your pulled part has shipped: ${bounty.part_name}`,
            notifyText: `${displayName} shipped your ${bounty.part_name} via ${command.shippingCarrier} (tracking: ${command.trackingNumber}). Confirm delivery at https://junkyardindex.com/bounties?bounty=${bounty.id} once it arrives.`,
          };
        }

        if (command.action === "confirm_delivery") {
          if (bounty.buyer_user_id !== userId)
            return yield* new BountyProblem({
              status: 403,
              message: "Only the buyer can confirm delivery.",
            });

          if (!canTransitionBounty(bounty.status, "completed"))
            return yield* new BountyProblem({
              status: 409,
              message: "Only a pulled or shipped bounty can be marked completed.",
            });

          if (isUnpaid(bounty.escrow_status))
            return yield* new BountyProblem({
              status: 409,
              message: "Pay for this bounty before you confirm delivery.",
            });

          // The money is no longer held, so there is nothing to pay the puller with.
          if (bounty.escrow_status !== "funded_held")
            return yield* new BountyProblem({
              status: 409,
              message: "This payment was refunded, so there is nothing to confirm.",
            });

          yield* sql`UPDATE bounties.bounty
          SET status = 'completed',
              escrow_status = 'ready_for_payout',
              completed_at = now(),
              updated_at = now()
          WHERE id = ${bounty.id}::uuid`;

          return {
            id: bounty.id,
            action: command.action,
            status: "completed",
            notifyUserId: bounty.claimed_by_user_id,
            notifySubject: `Delivery confirmed: ${bounty.part_name}`,
            notifyText: `The buyer confirmed delivery of ${bounty.part_name}. Your bounty is marked completed on https://junkyardindex.com/bounties?bounty=${bounty.id}`,
          };
        }

        if (bounty.buyer_user_id !== userId)
          return yield* new BountyProblem({
            status: 403,
            message: "Only the buyer can cancel this bounty.",
          });

        // Repeating a cancel is safe, and is how a buyer retries a refund that did not go through.
        if (bounty.status === "cancelled")
          return {
            id: bounty.id,
            action: command.action,
            status: "cancelled",
            notifyUserId: null,
            notifySubject: null,
            notifyText: null,
          };

        if (!canCancelBounty(bounty.status, bounty.escrow_status))
          return yield* new BountyProblem({
            status: 409,
            message: "A paid bounty cannot be cancelled once the part is pulled.",
          });

        yield* sql`UPDATE bounties.bounty
        SET status = 'cancelled', updated_at = now()
        WHERE id = ${bounty.id}::uuid`;

        return {
          id: bounty.id,
          action: command.action,
          status: "cancelled",
          notifyUserId: bounty.claimed_by_user_id,
          notifySubject: bounty.claimed_by_user_id ? `Bounty cancelled: ${bounty.part_name}` : null,
          notifyText: bounty.claimed_by_user_id
            ? `The buyer cancelled the bounty for ${bounty.part_name}.`
            : null,
        };
      }),
    )
    .pipe(
      Effect.catchTag("SqlError", () =>
        Effect.fail(new BountyProblem({ status: 503, message: "Database error updating bounty." })),
      ),
    );
});

const PublicBountyOgRow = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["open", "claimed", "pulled", "shipped", "completed"]),
  part_name: Schema.String,
  year_min: Schema.Int,
  year_max: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  bounty_cents: Schema.Int,
  destination_city: Schema.NullOr(Schema.String),
  destination_state: Schema.NullOr(Schema.String),
});

export interface PublicBountyOg {
  readonly id: string;
  readonly status: "open" | "claimed" | "pulled" | "shipped" | "completed";
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly destinationCity: string | null;
  readonly destinationState: string | null;
}

/**
 * Reads only the public non-PII fields needed to render a single bounty OG card.
 * Never selects ZIP codes, buyer names, puller names, or contact details.
 */
export const readPublicBountyOgById = Effect.fnUntraced(function* (bountyId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(PublicBountyOgRow))(
    yield* sql`SELECT
        id::text AS id,
        status,
        part_name,
        year_min,
        year_max,
        make,
        model,
        bounty_cents,
        destination_city,
        destination_state
      FROM bounties.bounty
      WHERE id = ${bountyId}::uuid
        AND status <> 'cancelled'
      LIMIT 1`,
  );

  if (!row) return null;

  return {
    id: row.id,
    status: row.status,
    partName: row.part_name,
    yearMin: row.year_min,
    yearMax: row.year_max,
    make: row.make,
    model: row.model,
    bountyCents: row.bounty_cents,
    destinationCity: row.destination_city,
    destinationState: row.destination_state,
  } satisfies PublicBountyOg;
});
