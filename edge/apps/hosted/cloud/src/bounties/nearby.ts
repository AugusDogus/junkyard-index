import { milesBetween } from "@junkyard-index/inventory/distance";
import { Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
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
    const destMiles =
      bounty.destinationLat !== null && bounty.destinationLng !== null
        ? Math.round(
            milesBetween(origin, { lat: bounty.destinationLat, lng: bounty.destinationLng }),
          )
        : null;

    let matchedDistance: number | null =
      destMiles !== null && destMiles <= radiusMiles ? destMiles : null;

    if (matchedDistance === null) {
      matchedDistance = yield* closestDonorWithinRadius(bounty, origin, radiusMiles);
    }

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
