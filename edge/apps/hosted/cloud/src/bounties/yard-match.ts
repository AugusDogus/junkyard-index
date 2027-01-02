import { milesBetween } from "@junkyard-index/inventory/distance";
import type { LocalYardBounty } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readSearchVisibility } from "../search-visibility.ts";
import { bountyMatchesVehicle } from "./bounty-search.ts";
import { ROUGH_ERROR_MILES, roughDegrees } from "./destination.ts";

export interface OpenBountyCandidate {
  readonly id: string;
  readonly buyerUserId?: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  /** Rough, because every reader of these candidates shows them to people outside the bounty. */
  readonly destinationLat: number | null;
  readonly destinationLng: number | null;
  readonly bountyCents: number;
  readonly platformFeeCents: number;
  readonly pullerPayoutCents: number;
  readonly shippingCents: number;
}

export interface NearbyBountyCandidate extends OpenBountyCandidate {
  readonly pickupOnly: boolean;
  readonly destinationState: string | null;
  readonly preferredYard: string | null;
}

export interface YardVehicleCandidate {
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly trim?: string | null | undefined;
  readonly source_model?: string | null | undefined;
}

export function matchOpenBountiesForYard(
  yard: { readonly lat: number; readonly lng: number },
  vehicles: readonly YardVehicleCandidate[],
  openBounties: readonly OpenBountyCandidate[],
  maxResults = 3,
): readonly LocalYardBounty[] {
  const matched: LocalYardBounty[] = [];

  for (const bounty of openBounties) {
    let matchingVehiclesCount = 0;

    for (const vehicle of vehicles) {
      if (bountyMatchesVehicle(bounty, vehicle)) matchingVehiclesCount += 1;
    }

    const distanceMiles =
      bounty.destinationLat !== null && bounty.destinationLng !== null
        ? Math.round(milesBetween(yard, { lat: bounty.destinationLat, lng: bounty.destinationLng }))
        : null;

    const isOnLot = matchingVehiclesCount > 0;
    const isNearby = distanceMiles !== null && distanceMiles <= 50 + ROUGH_ERROR_MILES;

    if (!isOnLot && !isNearby) continue;

    matched.push({
      id: bounty.id,
      partName: bounty.partName,
      yearMin: bounty.yearMin,
      yearMax: bounty.yearMax,
      make: bounty.make,
      model: bounty.model,
      bountyCents: bounty.bountyCents,
      platformFeeCents: bounty.platformFeeCents,
      pullerPayoutCents: bounty.pullerPayoutCents,
      shippingCents: bounty.shippingCents,
      matchKind: isOnLot ? "on_lot" : "nearby",
      matchingVehiclesCount,
      distanceMiles,
    });
  }

  matched.sort((a, b) => {
    if (a.matchKind !== b.matchKind) return a.matchKind === "on_lot" ? -1 : 1;

    const aPayout = a.pullerPayoutCents ?? a.bountyCents;
    const bPayout = b.pullerPayoutCents ?? b.bountyCents;

    if (a.matchKind === "on_lot") {
      if (bPayout !== aPayout) return bPayout - aPayout;

      return b.matchingVehiclesCount - a.matchingVehiclesCount;
    }

    const aDist = a.distanceMiles ?? 9999;
    const bDist = b.distanceMiles ?? 9999;

    if (aDist !== bDist) return aDist - bDist;

    return bPayout - aPayout;
  });

  return matched.slice(0, maxResults);
}

const OpenBountyRow = Schema.Struct({
  id: Schema.String,
  buyer_user_id: Schema.String,
  part_name: Schema.String,
  year_min: Schema.Int,
  year_max: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  pickup_only: Schema.Boolean,
  destination_state: Schema.NullOr(Schema.String),
  preferred_yard: Schema.NullOr(Schema.String),
  destination_lat: Schema.NullOr(Schema.Number),
  destination_lng: Schema.NullOr(Schema.Number),
  bounty_cents: Schema.Int,
  platform_fee_cents: Schema.Int,
  shipping_cents: Schema.Int,
});

export const readOpenBountyCandidatesOption = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(OpenBountyRow))(
    yield* sql`SELECT
      id::text AS id,
      buyer_user_id,
      part_name,
      year_min,
      year_max,
      make,
      model,
      delivery_preference = 'local_pickup' AS pickup_only,
      destination_state,
      preferred_yard,
      destination_lat,
      destination_lng,
      bounty_cents,
      platform_fee_cents,
      shipping_cents
    FROM bounties.bounty
    WHERE status = 'open'
    ORDER BY created_at DESC
    LIMIT 50`,
  );

  return Option.some(
    rows.map((row): NearbyBountyCandidate => ({
      id: row.id,
      buyerUserId: row.buyer_user_id,
      partName: row.part_name,
      yearMin: row.year_min,
      yearMax: row.year_max,
      make: row.make,
      model: row.model,
      pickupOnly: row.pickup_only,
      destinationState: row.destination_state,
      preferredYard: row.preferred_yard,
      destinationLat: roughDegrees(row.destination_lat),
      destinationLng: roughDegrees(row.destination_lng),
      bountyCents: row.bounty_cents,
      platformFeeCents: row.platform_fee_cents,
      pullerPayoutCents: Math.max(0, row.bounty_cents - row.platform_fee_cents),
      shippingCents: row.shipping_cents,
    })),
  );
}).pipe(Effect.orElseSucceed((): Option.Option<readonly NearbyBountyCandidate[]> => Option.none()));

/**
 * The open requests, read again after 30 seconds. It keeps only a finished answer, so requests
 * never wait on each other, and a failed read is not kept.
 */
export const createRecentOpenBounties = () => {
  let last: { readonly at: number; readonly value: readonly OpenBountyCandidate[] } | null = null;

  return Effect.fnUntraced(function* (now: number) {
    if (last && now - last.at < 30_000) return Option.some(last.value);
    const read = yield* readOpenBountyCandidatesOption;

    if (Option.isSome(read)) last = { at: now, value: read.value };

    return read;
  });
};

export const readOpenBountyCandidates = readOpenBountyCandidatesOption.pipe(
  Effect.map(Option.getOrElse((): readonly NearbyBountyCandidate[] => [])),
);

export function parseYardBountiesSlug(path: string): string | null {
  const match = /^\/api\/bounties\/for-yard\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(path);

  return match?.[1] ?? null;
}

const YardLookupRow = Schema.Struct({
  source: Schema.String,
  code: Schema.String,
  path: Schema.String,
  headline: Schema.String,
  lat: Schema.Number,
  lng: Schema.Number,
});

const YardVehicleRow = Schema.Struct({
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  source_model: Schema.NullOr(Schema.String),
});

export const readYardLocalBountiesResponse = Effect.fnUntraced(function* (slug: string) {
  const sql = yield* SqlClient.SqlClient;

  const [yard] = yield* Schema.decodeUnknownEffect(Schema.Array(YardLookupRow))(
    yield* sql`SELECT
      source,
      code,
      path,
      coalesce(context->'yard'->>'headline', '') AS headline,
      (context->'yard'->>'lat')::float8 AS lat,
      (context->'yard'->>'lng')::float8 AS lng
    FROM inventory.native_yard_context
    WHERE context->'yard'->'path'->>'slug' = ${slug}
    LIMIT 1`,
  );

  if (!yard) {
    return yield* HttpServerResponse.json(
      { error: "Yard not found." },
      { status: 404, headers: { "cache-control": "public, max-age=60, s-maxage=60" } },
    );
  }

  const visibility = yield* readSearchVisibility(yield* Clock.currentTimeMillis);

  // A hidden yard offers no requests, not even the ones whose destination is near it.
  const openBounties = visibility.isYardHidden(yard.source, yard.code)
    ? []
    : yield* readOpenBountyCandidates;

  const vehicles =
    openBounties.length > 0
      ? yield* Schema.decodeUnknownEffect(Schema.Array(YardVehicleRow))(
          yield* sql`SELECT year, make, model, trim, source_model
            FROM inventory.vehicle
            WHERE source = ${yard.source}
              AND location_code = ${yard.code}
              AND missing_since_at IS NULL`,
        )
      : [];

  const bounties = matchOpenBountiesForYard(
    { lat: yard.lat, lng: yard.lng },
    vehicles,
    openBounties,
    5,
  );

  return yield* HttpServerResponse.json(
    {
      yardSlug: slug,
      yardPath: yard.path,
      yardName: yard.headline,
      bounties,
    },
    {
      headers: {
        "cache-control": "public, max-age=60, s-maxage=60",
      },
    },
  );
});
