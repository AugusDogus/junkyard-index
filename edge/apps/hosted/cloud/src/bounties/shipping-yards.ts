import type { BountyShippingYard } from "@junkyard-index/hosted-cloud-web/bounties";
import { milesBetween } from "@junkyard-index/inventory/distance";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import type { ZipCoordinatesResult } from "../dashboard-location.ts";
import { bountyVehicleSelection, type BountyVehicleTarget } from "./bounty-search.ts";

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

const VERIFIED_SOURCES = [...new Set(VERIFIED_SHIPPING_YARDS.map(([source]) => source))];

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

const isIngestionSource = Schema.is(IngestionSource);

function resolvePartsHref(
  source: string,
  partsUrl: string | null | undefined,
  detailsUrl: string | null | undefined,
  websiteUrl: string | null | undefined,
): string | null {
  const directParts = safeExternalUrl(partsUrl);

  if (directParts) return directParts;

  if (detailsUrl && isIngestionSource(source)) {
    const dest = VehicleDestination.resolve({ source, detailsUrl });

    if (dest.kind === "inventory" || dest.kind === "manual-search") return dest.href;
  }

  return safeExternalUrl(detailsUrl) ?? safeExternalUrl(websiteUrl);
}

function cleanPhone(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();

  if (!trimmed) return null;

  const digits = trimmed.replace(/\D/gu, "");

  return digits.length >= 7 ? trimmed : null;
}

const ShippingCandidateRow = Schema.Struct({
  source: Schema.String,
  location_code: Schema.String,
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

export const findMatchingShippingYards = Effect.fnUntraced(function* (
  target: BountyVehicleTarget,
  origin: { readonly lat: number; readonly lng: number } | null,
  limit = 3,
): Effect.fn.Return<readonly BountyShippingYard[], never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const base = yield* bountyVehicleSelection(target);

  const where = base.filtered
    ? sql`${base.where} AND source IN ${sql.in(VERIFIED_SOURCES)} AND (card->>'isMissing')::boolean IS NOT TRUE`
    : sql`WHERE source IN ${sql.in(VERIFIED_SOURCES)} AND (card->>'isMissing')::boolean IS NOT TRUE`;

  const rows = yield* sql`WITH matched AS (
      SELECT source, location_code, card, known, arrival_ts, vin
      FROM search.vehicle
      ${where}
      ORDER BY known DESC, arrival_ts DESC, vin
      LIMIT 400
    )
    SELECT
      m.source,
      m.location_code,
      coalesce(nullif(trim(y.name), ''), m.card->>'locationName') AS location_name,
      coalesce(nullif(trim(y.city), ''), m.card->>'locationCity') AS location_city,
      coalesce(m.card->>'stateAbbr', '') AS state_abbr,
      coalesce((m.card #>> '{_geoloc,lat}')::float8, y.lat) AS lat,
      coalesce((m.card #>> '{_geoloc,lng}')::float8, y.lng) AS lng,
      m.card->>'partsUrl' AS parts_url,
      m.card->>'detailsUrl' AS details_url,
      y.website_url,
      y.phone
    FROM matched m
    JOIN inventory.yard y ON y.source = m.source AND y.code = m.location_code`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ShippingCandidateRow))),
    Effect.orElseSucceed(() => []),
  );

  interface Bucket {
    readonly yardName: string;
    readonly city: string;
    readonly stateAbbr: string;
    readonly source: string;
    vehicleCount: number;
    readonly distanceMiles: number | null;
    partsHref: string | null;
    phone: string | null;
  }

  const byYard = new Map<string, Bucket>();

  for (const row of rows) {
    if (!isVerifiedShippingYard(row.source, row.location_code)) continue;

    const key = `${row.source}:${row.location_code}`;

    const candidateHref = resolvePartsHref(
      row.source,
      row.parts_url,
      row.details_url,
      row.website_url,
    );

    const candidatePhone = cleanPhone(row.phone);
    const existing = byYard.get(key);

    if (existing) {
      existing.vehicleCount += 1;

      if (!existing.partsHref && candidateHref) existing.partsHref = candidateHref;

      if (!existing.phone && candidatePhone) existing.phone = candidatePhone;

      continue;
    }

    const distanceMiles =
      origin && row.lat !== null && row.lng !== null
        ? Math.round(milesBetween(origin, { lat: row.lat, lng: row.lng }))
        : null;

    byYard.set(key, {
      yardName: row.location_name,
      city: row.location_city,
      stateAbbr: row.state_abbr,
      source: row.source,
      vehicleCount: 1,
      distanceMiles,
      partsHref: candidateHref,
      phone: candidatePhone,
    });
  }

  const yards = [...byYard.values()]
    .filter((yard) => yard.partsHref !== null || yard.phone !== null)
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
    .slice(0, limit)
    .map((yard): BountyShippingYard => ({
      yardName: yard.yardName,
      city: yard.city,
      stateAbbr: yard.stateAbbr,
      source: yard.source,
      vehicleCount: yard.vehicleCount,
      distanceMiles: yard.distanceMiles,
      partsHref: yard.partsHref,
      phone: yard.phone,
    }));

  return yards;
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
    !model ||
    model.length > 120 ||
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
