import type { BountyShippingYard } from "@junkyard-index/hosted-cloud-web/bounties";
import { milesBetween } from "@junkyard-index/inventory/distance";
import { urgModelPageUrl } from "@junkyard-index/inventory/vehicle-destination";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import type { ZipCoordinatesResult } from "../dashboard-location.ts";
import type { SearchVisibility } from "../search-visibility.ts";
import type { ShippingYard } from "./match-format.ts";
import {
  bountyVehicleSelection,
  hasSearchableTerms,
  type BountyVehicleTarget,
} from "./bounty-search.ts";

/**
 * Yards with reviewed primary storefront or homepage evidence of shipping parts
 * (audited in `docs/runbooks/yard-service-classification.md`). Full-service yards
 * that only show "In-Store Pickup Available" or "Call For Price" are excluded.
 */
export const VERIFIED_SHIPPING_YARDS: readonly (readonly [source: string, code: string])[] = [
  // hollanderstores (21 yards with explicit Ship for $X / FREE Shipping! / Get Shipping Quote / world shipping)
  ["hollanderstores", "a1nm"],
  ["hollanderstores", "aabcoautoparts"],
  ["hollanderstores", "aceautoparts"],
  ["hollanderstores", "autorecycling"],
  ["hollanderstores", "awcaw"],
  ["hollanderstores", "bandmauto"],
  ["hollanderstores", "biloxiauto"],
  ["hollanderstores", "blvdautoparts"],
  ["hollanderstores", "canddautopart"],
  ["hollanderstores", "conrads"],
  ["hollanderstores", "flap"],
  ["hollanderstores", "florasauto"],
  ["hollanderstores", "gogoautoparts"],
  ["hollanderstores", "kramers"],
  ["hollanderstores", "riteway"],
  ["hollanderstores", "robertsons"],
  ["hollanderstores", "rockitopauto"],
  ["hollanderstores", "rogersauto"],
  ["hollanderstores", "terryvilleauto"],
  ["hollanderstores", "tvilleauto"],
  ["hollanderstores", "waugh"],
  // urgiis (11 yards with explicit shipping policies/statements on their own sites)
  ["urgiis", "ace-st-paul"],
  ["urgiis", "chuckran"],
  ["urgiis", "chucks"],
  ["urgiis", "ace-iowa"],
  ["urgiis", "az"],
  ["urgiis", "dings"],
  ["urgiis", "fitz"],
  ["urgiis", "higgins"],
  ["urgiis", "norbs"],
  ["urgiis", "stroud"],
  ["urgiis", "tilghmans"],
  // Single-yard sources (7 yards with explicit nationwide/door/worldwide shipping statements)
  ["aviation", "tucson"],
  ["beavers", "kannapolis"],
  ["cars4parts", "armington"],
  ["hawaiiparts", "kapolei"],
  ["northwest", "anchorage"],
  ["jandj", "marshallville"],
  ["autorecycler", "1348695171700984260__LOOKUP__1727808874603x499378618447920300"],
];

const VERIFIED_SHIPPING_KEYS = new Set(
  VERIFIED_SHIPPING_YARDS.map(([source, code]) => `${source}:${code}`),
);

const VERIFIED_PAIR_SOURCES = VERIFIED_SHIPPING_YARDS.map(([source]) => source);
const VERIFIED_PAIR_CODES = VERIFIED_SHIPPING_YARDS.map(([, code]) => code);

export function isVerifiedShippingYard(source: string, code: string): boolean {
  return VERIFIED_SHIPPING_KEYS.has(`${source}:${code}`);
}

function safeExternalUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();

  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;

    return parsed.toString();
  } catch {
    return null;
  }
}

function resolvePartsHref(
  partsUrl: string | null | undefined,
  detailsUrl: string | null | undefined,
  websiteUrl: string | null | undefined,
): string | null {
  const directParts = safeExternalUrl(partsUrl);

  if (directParts) return directParts;

  const details = safeExternalUrl(detailsUrl);

  if (details) return urgModelPageUrl(details) ?? details;

  return safeExternalUrl(websiteUrl);
}

function cleanPhone(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();

  if (!trimmed) return null;

  const digits = trimmed.replace(/\D/gu, "");

  return digits.length >= 7 ? trimmed : null;
}

const ShippingYardAggRow = Schema.Struct({
  source: Schema.String,
  location_code: Schema.String,
  vehicle_count: Schema.Int,
  location_name: Schema.String,
  location_city: Schema.String,
  state_abbr: Schema.String,
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  parts_url: Schema.NullOr(Schema.String),
  details_url: Schema.NullOr(Schema.String),
  website_url: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});

/** Every verified yard that ships and has a fitting car. */
export const readShippingYards = Effect.fnUntraced(function* (
  target: BountyVehicleTarget,
  visibility?: SearchVisibility,
) {
  const sql = yield* SqlClient.SqlClient;
  const base = yield* bountyVehicleSelection(target, visibility);

  const candidateWhere = base.filtered
    ? sql`${base.where} AND (card->>'isMissing')::boolean IS NOT TRUE`
    : sql`WHERE (card->>'isMissing')::boolean IS NOT TRUE`;

  // Materialize the text-index vehicle match before filtering to the 39 verified
  // yards so Postgres always uses the GIN words/search_tokens indexes instead of
  // nested-looping every car in newest_yard across all 39 yards.
  const rows = yield* sql`WITH candidates AS MATERIALIZED (
      SELECT source, location_code, known, arrival_ts, vin, card
      FROM search.vehicle
      ${candidateWhere}
    ),
    verified AS (
      SELECT v_source, v_code
      FROM unnest(${VERIFIED_PAIR_SOURCES}::text[], ${VERIFIED_PAIR_CODES}::text[]) AS t(v_source, v_code)
    ),
    matched AS (
      SELECT
        c.source,
        c.location_code,
        count(*)::int AS vehicle_count,
        (array_agg(c.card->>'locationName' ORDER BY c.known DESC, c.arrival_ts DESC, c.vin))[1] AS card_location_name,
        (array_agg(c.card->>'locationCity' ORDER BY c.known DESC, c.arrival_ts DESC, c.vin))[1] AS card_location_city,
        (array_agg(c.card->>'stateAbbr' ORDER BY c.known DESC, c.arrival_ts DESC, c.vin))[1] AS card_state_abbr,
        (array_agg((c.card #>> '{_geoloc,lat}')::float8 ORDER BY c.known DESC, c.arrival_ts DESC, c.vin)
          FILTER (WHERE c.card #>> '{_geoloc,lat}' IS NOT NULL))[1] AS card_lat,
        (array_agg((c.card #>> '{_geoloc,lng}')::float8 ORDER BY c.known DESC, c.arrival_ts DESC, c.vin)
          FILTER (WHERE c.card #>> '{_geoloc,lng}' IS NOT NULL))[1] AS card_lng,
        (array_agg(c.card->>'partsUrl' ORDER BY c.known DESC, c.arrival_ts DESC, c.vin)
          FILTER (WHERE nullif(trim(c.card->>'partsUrl'), '') IS NOT NULL))[1] AS parts_url,
        (array_agg(c.card->>'detailsUrl' ORDER BY c.known DESC, c.arrival_ts DESC, c.vin)
          FILTER (WHERE nullif(trim(c.card->>'detailsUrl'), '') IS NOT NULL))[1] AS details_url
      FROM candidates c
      JOIN verified v ON v.v_source = c.source AND v.v_code = c.location_code
      GROUP BY c.source, c.location_code
    )
    SELECT
      m.source,
      m.location_code,
      m.vehicle_count,
      coalesce(nullif(trim(y.name), ''), m.card_location_name, '') AS location_name,
      coalesce(nullif(trim(y.city), ''), m.card_location_city, '') AS location_city,
      coalesce(m.card_state_abbr, '') AS state_abbr,
      coalesce(m.card_lat, y.lat) AS lat,
      coalesce(m.card_lng, y.lng) AS lng,
      m.parts_url,
      m.details_url,
      y.website_url,
      y.phone
    FROM matched m
    JOIN inventory.yard y ON y.source = m.source AND y.code = m.location_code`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ShippingYardAggRow))),
  );

  return rows.flatMap((row): (typeof ShippingYard.Type)[] => {
    if (!isVerifiedShippingYard(row.source, row.location_code)) return [];

    const partsHref = resolvePartsHref(row.parts_url, row.details_url, row.website_url);
    const phone = cleanPhone(row.phone);

    if (partsHref === null && phone === null) return [];

    return [
      {
        yardName: row.location_name,
        city: row.location_city,
        stateAbbr: row.state_abbr,
        source: row.source,
        vehicleCount: row.vehicle_count,
        lat: row.lat,
        lng: row.lng,
        partsHref,
        phone,
      },
    ];
  });
});

export function nearestShippingYards(
  yards: readonly (typeof ShippingYard.Type)[],
  origin: { readonly lat: number; readonly lng: number } | null,
  limit = 3,
): readonly BountyShippingYard[] {
  return yards
    .map(({ lat, lng, ...yard }) => ({
      ...yard,
      distanceMiles:
        origin && lat !== null && lng !== null
          ? Math.round(milesBetween(origin, { lat, lng }))
          : null,
    }))
    .sort((a, b) => {
      if (a.distanceMiles !== null && b.distanceMiles !== null) {
        if (a.distanceMiles !== b.distanceMiles) return a.distanceMiles - b.distanceMiles;
      } else if (a.distanceMiles !== null) {
        return -1;
      } else if (b.distanceMiles !== null) {
        return 1;
      }

      if (b.vehicleCount !== a.vehicleCount) return b.vehicleCount - a.vehicleCount;

      return a.yardName.localeCompare(b.yardName);
    })
    .slice(0, limit);
}

export const findMatchingShippingYards = Effect.fnUntraced(function* (
  target: BountyVehicleTarget,
  origin: { readonly lat: number; readonly lng: number } | null,
  limit = 3,
) {
  return nearestShippingYards(yield* readShippingYards(target), origin, limit);
});

export type ShippingZipResolver = (zip: string) => Effect.Effect<ZipCoordinatesResult>;

export const shippingYardsResponse = Effect.fnUntraced(function* (
  url: URL,
  zipResolver: ShippingZipResolver,
) {
  const make = url.searchParams.get("make")?.trim() ?? "";
  const model = url.searchParams.get("model")?.trim() ?? "";
  const yearMin = Number(url.searchParams.get("yearMin"));
  const yearMax = Number(url.searchParams.get("yearMax"));
  const rawZip = url.searchParams.get("zip")?.trim() ?? "";

  if (
    !make ||
    make.length > 80 ||
    !hasSearchableTerms(make) ||
    !model ||
    model.length > 120 ||
    !hasSearchableTerms(model) ||
    !Number.isInteger(yearMin) ||
    !Number.isInteger(yearMax) ||
    yearMin < 1950 ||
    yearMax > 2030 ||
    yearMax < yearMin
  ) {
    return yield* HttpServerResponse.json(
      { error: "Valid make, model, yearMin, and yearMax query parameters are required." },
      { status: 400, headers: { "cache-control": "private, no-store" } },
    );
  }

  let origin: { readonly lat: number; readonly lng: number } | null = null;

  if (/^\d{5}$/u.test(rawZip)) {
    const resolved = yield* zipResolver(rawZip).pipe(
      Effect.orElseSucceed(() => ({ kind: "unavailable" as const })),
    );

    if (resolved.kind === "ok") origin = { lat: resolved.lat, lng: resolved.lng };
  }

  const yards = yield* findMatchingShippingYards({ yearMin, yearMax, make, model }, origin, 3);

  return yield* HttpServerResponse.json(
    { yards },
    {
      headers: { "cache-control": "public, max-age=60, s-maxage=60" },
    },
  );
});
