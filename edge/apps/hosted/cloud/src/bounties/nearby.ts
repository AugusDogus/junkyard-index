import { milesBetween } from "@junkyard-index/inventory/distance";
import type { NearbySavedSearchBounty, SavedSearchRow } from "@junkyard-index/search/saved-search";
import { Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { ROUGH_ERROR_MILES } from "./destination.ts";
import { readOpenBountyCandidates, type OpenBountyCandidate } from "./yard-match.ts";

export interface NearbyBountyMatch {
  readonly id: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly platformFeeCents: number;
  readonly pullerPayoutCents: number;
  readonly shippingCents: number;
  readonly distanceMiles: number;
}

export interface NearbyBountiesSummary {
  readonly count: number;
  readonly maxBountyCents: number;
  readonly maxPullerPayoutCents: number;
  readonly topBounty: NearbyBountyMatch | null;
  readonly zip: string | null;
  readonly radiusMiles: number;
}

const CoordRow = Schema.Struct({
  lat: Schema.Number,
  lng: Schema.Number,
});

function boundingBox(origin: { readonly lat: number; readonly lng: number }, radiusMiles: number) {
  const latDelta = radiusMiles / 69;
  const cosLat = Math.max(0.2, Math.cos((origin.lat * Math.PI) / 180));
  const lngDelta = radiusMiles / (69 * cosLat);

  return {
    minLat: origin.lat - latDelta,
    maxLat: origin.lat + latDelta,
    minLng: origin.lng - lngDelta,
    maxLng: origin.lng + lngDelta,
  };
}

const closestDonorWithinRadius = Effect.fnUntraced(function* (
  bounty: OpenBountyCandidate,
  origin: { readonly lat: number; readonly lng: number },
  radiusMiles: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const makeLower = bounty.make.trim().toLocaleLowerCase("en-US");
  const modelToken = bounty.model.trim().toLocaleLowerCase("en-US").split(/\s+/u)[0] ?? "";
  const modelPattern = modelToken ? `%${modelToken}%` : "%";
  const box = boundingBox(origin, radiusMiles);

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(CoordRow))(
    yield* sql`SELECT
        (card #>> '{_geoloc,lat}')::float8 AS lat,
        (card #>> '{_geoloc,lng}')::float8 AS lng
      FROM search.vehicle
      WHERE year BETWEEN ${bounty.yearMin} AND ${bounty.yearMax}
        AND make_aliases @> ARRAY[${makeLower}]::text[]
        AND lower(card->>'model') LIKE ${modelPattern}
        AND (card->>'isMissing')::boolean IS NOT TRUE
        AND (card #>> '{_geoloc,lat}')::float8 BETWEEN ${box.minLat} AND ${box.maxLat}
        AND (card #>> '{_geoloc,lng}')::float8 BETWEEN ${box.minLng} AND ${box.maxLng}
      LIMIT 25`,
  ).pipe(Effect.orElseSucceed(() => []));

  let best: number | null = null;

  for (const row of rows) {
    const miles = Math.round(milesBetween(origin, { lat: row.lat, lng: row.lng }));

    if (miles <= radiusMiles && (best === null || miles < best)) best = miles;
  }

  return best;
});

/** Miles to the destination or a matching car, or null when neither can be within the radius. */
const matchDistance = Effect.fnUntraced(function* (
  bounty: OpenBountyCandidate,
  origin: { readonly lat: number; readonly lng: number },
  radiusMiles: number,
) {
  const destMiles =
    bounty.destinationLat !== null && bounty.destinationLng !== null
      ? Math.round(milesBetween(origin, { lat: bounty.destinationLat, lng: bounty.destinationLng }))
      : null;

  if (destMiles !== null && destMiles <= radiusMiles) return destMiles;

  const donorMiles = yield* closestDonorWithinRadius(bounty, origin, radiusMiles);

  if (donorMiles !== null) return donorMiles;

  return destMiles !== null && destMiles <= radiusMiles + ROUGH_ERROR_MILES ? destMiles : null;
});

export function summarizeNearbyBounties(
  matches: readonly NearbyBountyMatch[],
  zip: string | null,
  radiusMiles: number,
): NearbyBountiesSummary {
  if (matches.length === 0) {
    return {
      count: 0,
      maxBountyCents: 0,
      maxPullerPayoutCents: 0,
      topBounty: null,
      zip,
      radiusMiles,
    };
  }

  const sorted = [...matches].sort((a, b) => {
    if (b.pullerPayoutCents !== a.pullerPayoutCents)
      return b.pullerPayoutCents - a.pullerPayoutCents;

    return a.distanceMiles - b.distanceMiles;
  });

  const top = sorted[0] ?? null;
  const maxBountyCents = sorted.reduce((max, item) => Math.max(max, item.bountyCents), 0);

  return {
    count: sorted.length,
    maxBountyCents,
    maxPullerPayoutCents: top?.pullerPayoutCents ?? 0,
    topBounty: top,
    zip,
    radiusMiles,
  };
}

export const readNearbyOpenBounties = Effect.fnUntraced(function* (
  origin: { readonly lat: number; readonly lng: number },
  zip: string | null,
  radiusMiles: number,
) {
  const openBounties = yield* readOpenBountyCandidates;

  if (openBounties.length === 0) return summarizeNearbyBounties([], zip, radiusMiles);

  const matches: NearbyBountyMatch[] = [];

  for (const bounty of openBounties) {
    const matchedDistance = yield* matchDistance(bounty, origin, radiusMiles);

    if (matchedDistance !== null) {
      matches.push({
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
        distanceMiles: matchedDistance,
      });
    }
  }

  return summarizeNearbyBounties(matches, zip, radiusMiles);
});

const UserLocationRow = Schema.Struct({
  zip: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
});

const SavedSearchFilterRow = Schema.Struct({
  filters: Schema.String,
});

const SavedNearFilter = Schema.Struct({
  near: Schema.optionalKey(
    Schema.Struct({
      lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
      lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
    }),
  ),
});

export const readRecipientAlertLocation = Effect.fnUntraced(function* (
  userId: string,
  searchIds: readonly string[],
) {
  const sql = yield* SqlClient.SqlClient;

  const [userRow] = yield* Schema.decodeUnknownEffect(Schema.Array(UserLocationRow))(
    yield* sql`SELECT
      location_zip_code AS zip,
      location_lat AS lat,
      location_lng AS lng
    FROM auth."user"
    WHERE id = ${userId}
    LIMIT 1`,
  ).pipe(Effect.orElseSucceed(() => []));

  const userZip = userRow?.zip && /^\d{5}$/u.test(userRow.zip.trim()) ? userRow.zip.trim() : null;

  if (searchIds.length > 0) {
    const filterRows = yield* Schema.decodeUnknownEffect(Schema.Array(SavedSearchFilterRow))(
      yield* sql`SELECT filters FROM alerts.saved_search
        WHERE user_id = ${userId} AND id IN ${sql.in(searchIds)}`,
    ).pipe(Effect.orElseSucceed(() => []));

    for (const row of filterRows) {
      const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(SavedNearFilter))(
        row.filters,
      );

      if (Option.isSome(parsed) && parsed.value.near) {
        return {
          lat: parsed.value.near.lat,
          lng: parsed.value.near.lng,
          zip: userZip,
        };
      }
    }
  }

  if (
    userRow &&
    userRow.lat !== null &&
    userRow.lng !== null &&
    Number.isFinite(userRow.lat) &&
    Number.isFinite(userRow.lng)
  ) {
    return {
      lat: userRow.lat,
      lng: userRow.lng,
      zip: userZip,
    };
  }

  return null;
});

const hasDonorInWatchedYardsOrStates = Effect.fnUntraced(function* (
  bounty: OpenBountyCandidate,
  yardsLower: readonly string[],
  statesUpper: readonly string[],
) {
  if (yardsLower.length === 0 && statesUpper.length === 0) return false;

  const sql = yield* SqlClient.SqlClient;
  const makeLower = bounty.make.trim().toLocaleLowerCase("en-US");
  const modelToken = bounty.model.trim().toLocaleLowerCase("en-US").split(/\s+/u)[0] ?? "";
  const modelPattern = modelToken ? `%${modelToken}%` : "%";

  const scopeClauses = [];

  if (yardsLower.length > 0) {
    scopeClauses.push(sql`lower(coalesce(card->>'locationName', '')) IN ${sql.in(yardsLower)}`);
  }

  if (statesUpper.length > 0) {
    scopeClauses.push(sql`upper(coalesce(card->>'stateAbbr', '')) IN ${sql.in(statesUpper)}`);
  }

  const rows = yield* sql`SELECT 1 AS hit
    FROM search.vehicle
    WHERE year BETWEEN ${bounty.yearMin} AND ${bounty.yearMax}
      AND make_aliases @> ARRAY[${makeLower}]::text[]
      AND lower(card->>'model') LIKE ${modelPattern}
      AND (card->>'isMissing')::boolean IS NOT TRUE
      AND (${sql.or(scopeClauses)})
    LIMIT 1`.pipe(Effect.orElseSucceed(() => []));

  return rows.length > 0;
});

export const findNearbyBountiesForSavedSearches = Effect.fnUntraced(function* (
  userId: string,
  searches: readonly SavedSearchRow[],
  limit = 3,
) {
  const empty: readonly NearbySavedSearchBounty[] = [];

  const openBounties = (yield* readOpenBountyCandidates).filter(
    (bounty) => bounty.buyerUserId !== userId,
  );

  if (openBounties.length === 0) return empty;

  const origins: { readonly lat: number; readonly lng: number; readonly radiusMiles: number }[] =
    [];

  const yardSet = new Set<string>();
  const stateSet = new Set<string>();

  for (const search of searches) {
    if (search.filters.near) {
      origins.push({
        lat: search.filters.near.lat,
        lng: search.filters.near.lng,
        radiusMiles: Math.min(search.filters.near.radiusMiles, 100),
      });
    }

    for (const yard of search.filters.salvageYards ?? []) {
      const cleaned = yard.trim().toLocaleLowerCase("en-US");

      if (cleaned) yardSet.add(cleaned);
    }

    for (const state of search.filters.states ?? []) {
      const cleaned = state.trim().toUpperCase();

      if (/^[A-Z]{2}$/u.test(cleaned)) stateSet.add(cleaned);
    }
  }

  const sql = yield* SqlClient.SqlClient;

  const [userRow] = yield* Schema.decodeUnknownEffect(Schema.Array(UserLocationRow))(
    yield* sql`SELECT
      location_zip_code AS zip,
      location_lat AS lat,
      location_lng AS lng
    FROM auth."user"
    WHERE id = ${userId}
    LIMIT 1`,
  ).pipe(Effect.orElseSucceed(() => []));

  if (
    userRow &&
    userRow.lat !== null &&
    userRow.lng !== null &&
    Number.isFinite(userRow.lat) &&
    Number.isFinite(userRow.lng)
  ) {
    origins.push({ lat: userRow.lat, lng: userRow.lng, radiusMiles: 60 });
  }

  const yardsLower = [...yardSet];
  const statesUpper = [...stateSet];

  if (origins.length === 0 && yardsLower.length === 0 && statesUpper.length === 0) {
    return empty;
  }

  const matches: NearbySavedSearchBounty[] = [];

  for (const bounty of openBounties) {
    let bestDistance: number | null = null;
    let matched = false;

    for (const origin of origins) {
      const candidateDist = yield* matchDistance(bounty, origin, origin.radiusMiles);

      if (candidateDist !== null) {
        matched = true;

        if (bestDistance === null || candidateDist < bestDistance) {
          bestDistance = candidateDist;
        }
      }
    }

    if (!matched && (yardsLower.length > 0 || statesUpper.length > 0)) {
      matched = yield* hasDonorInWatchedYardsOrStates(bounty, yardsLower, statesUpper);
    }

    if (matched) {
      matches.push({
        id: bounty.id,
        partName: bounty.partName,
        yearMin: bounty.yearMin,
        yearMax: bounty.yearMax,
        make: bounty.make,
        model: bounty.model,
        pullerPayoutCents: bounty.pullerPayoutCents,
        shippingCents: bounty.shippingCents,
        distanceMiles: bestDistance,
      });
    }
  }

  matches.sort((a, b) => {
    if (b.pullerPayoutCents !== a.pullerPayoutCents) {
      return b.pullerPayoutCents - a.pullerPayoutCents;
    }

    return (a.distanceMiles ?? 9999) - (b.distanceMiles ?? 9999);
  });

  return matches.slice(0, limit);
});

export const nearbyBountiesResponse = Effect.fnUntraced(function* (url: URL) {
  const lat = Number(url.searchParams.get("lat"));
  const lng = Number(url.searchParams.get("lng"));
  const rawRadius = Number(url.searchParams.get("radius") ?? "50");
  const rawZip = url.searchParams.get("zip")?.trim() ?? "";
  const zip = /^\d{5}$/u.test(rawZip) ? rawZip : null;

  if (
    !url.searchParams.has("lat") ||
    !url.searchParams.has("lng") ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return yield* HttpServerResponse.json(
      { error: "Valid lat and lng query parameters are required." },
      { status: 400, headers: { "cache-control": "private, no-store" } },
    );
  }

  const radiusMiles =
    Number.isFinite(rawRadius) && rawRadius >= 1 && rawRadius <= 100 ? Math.round(rawRadius) : 50;

  const summary = yield* readNearbyOpenBounties({ lat, lng }, zip, radiusMiles).pipe(
    Effect.orElseSucceed(() => summarizeNearbyBounties([], zip, radiusMiles)),
  );

  return yield* HttpServerResponse.json(summary, {
    headers: { "cache-control": "public, max-age=60, s-maxage=60" },
  });
});
