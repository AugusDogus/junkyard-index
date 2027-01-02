import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { compileQueryWords } from "@junkyard-index/search/saved-search";
import { Clock, Effect, Match, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readSearchVisibility } from "../search-visibility.ts";
import { StoredYardContext } from "../yard/stored-context.ts";
import { PublicYardMakeCount, type PublicYardFeed, type PublicYardVehicle } from "./contract.ts";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PUBLIC_FEED_PATH_RE = /^\/api\/public\/yards\/([^/]+)\/feed$/u;
const INTERNAL_FEED_PATH_RE = /^\/internal\/public-yard-feed\/([^/]+)$/u;
const SITE_ORIGIN = "https://junkyardindex.com";
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;

export const PUBLIC_YARD_FEED_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
  "x-robots-tag": "noindex, nofollow",
} as const;

const PUBLIC_YARD_FEED_CACHE_CONTROL =
  "public, max-age=120, s-maxage=300, stale-while-revalidate=600";

const ContextRow = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  context: StoredYardContext,
});

const CountRow = Schema.Struct({
  total: Schema.Number,
  photos: Schema.Number,
});

const MatchedRow = Schema.Struct({
  matched: Schema.Number,
});

const VehicleDbRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Number,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stock_number: Schema.NullOr(Schema.String),
  image_url: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  added_at: Schema.Number,
  details_url: Schema.NullOr(Schema.String),
});

function decodeSlug(raw: string | undefined): string | null {
  if (!raw) return null;

  const decodedOpt = Option.liftThrowable(decodeURIComponent)(raw);

  if (Option.isNone(decodedOpt)) return null;

  const normalized = decodedOpt.value.trim().toLowerCase();

  return SLUG_RE.test(normalized) ? normalized : null;
}

export function parsePublicYardFeedSlug(pathname: string): string | null {
  const match = PUBLIC_FEED_PATH_RE.exec(pathname);

  return decodeSlug(match?.[1]);
}

export function parseInternalYardFeedSlug(pathname: string): string | null {
  const match = INTERNAL_FEED_PATH_RE.exec(pathname);

  return decodeSlug(match?.[1]);
}

export function clampFeedLimit(raw: string | null): number {
  if (!raw) return DEFAULT_LIMIT;

  const parsed = Number.parseInt(raw.trim(), 10);

  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;

  return Math.min(MAX_LIMIT, parsed);
}

export function parseFeedYear(raw: string | null): number | null {
  if (!raw) return null;

  const trimmed = raw.trim();

  if (!/^\d{4}$/u.test(trimmed)) return null;

  const year = Number(trimmed);

  return year >= 1900 && year <= 2035 ? year : null;
}

export function normalizeFeedSort(raw: string | null): "newest" | "year_desc" | "year_asc" {
  if (raw === "year_desc") return "year_desc";

  if (raw === "year_asc") return "year_asc";

  return "newest";
}

export interface ResolvedPublicPhotos {
  readonly photoUrl: string | null;
  readonly photoFallbackUrl: string | null;
}

export function resolvePublicPhotoUrls(rawImageUrl: string | null): ResolvedPublicPhotos {
  const trimmed = rawImageUrl?.trim() ?? "";

  if (!trimmed) return { photoUrl: null, photoFallbackUrl: null };

  if (trimmed.startsWith("/donor-photos/")) {
    const absolute = SITE_ORIGIN + trimmed;

    return { photoUrl: absolute, photoFallbackUrl: absolute };
  }

  if (!/^https?:\/\//iu.test(trimmed)) {
    return { photoUrl: null, photoFallbackUrl: null };
  }

  const relayTarget = YardPhotoRelay.wsrvSource(trimmed, SITE_ORIGIN);

  if (!relayTarget) {
    return { photoUrl: trimmed, photoFallbackUrl: trimmed };
  }

  const webpUrl =
    "https://wsrv.nl/?" +
    new URLSearchParams({
      url: relayTarget,
      w: "640",
      q: "78",
      output: "webp",
    }).toString();

  return {
    photoUrl: webpUrl,
    photoFallbackUrl: trimmed,
  };
}

export function resolvePublicDetailsUrl(rawDetailsUrl: string | null): string | null {
  const trimmed = rawDetailsUrl?.trim();

  if (!trimmed) return null;

  return VehicleDestination.urgModelPageUrl(trimmed, { includeStockAnchor: true }) ?? trimmed;
}

export const readPublicYardFeed = Effect.fnUntraced(function* (
  slug: string,
  searchParams: URLSearchParams,
) {
  const sql = yield* SqlClient.SqlClient;

  const contextRows = yield* sql`
    SELECT source, code, context
    FROM inventory.native_yard_context
    WHERE context #>> '{yard,path,slug}' = ${slug}
    LIMIT 1
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ContextRow))));

  const found = contextRows[0];

  const notFound = HttpServerResponse.json(
    { error: "Yard not found" },
    {
      status: 404,
      headers: {
        ...PUBLIC_YARD_FEED_CORS_HEADERS,
        "cache-control": "public, max-age=60",
      },
    },
  );

  // An unknown slug costs no visibility read.
  if (!found) return yield* notFound;

  const visibility = yield* readSearchVisibility(yield* Clock.currentTimeMillis);

  if (visibility.isYardHidden(found.source, found.code)) return yield* notFound;

  const yardCtx = found.context.yard;
  const source = found.source;
  const code = found.code;

  const qRaw = (searchParams.get("q") ?? "").trim().slice(0, 80);
  const makeRaw = (searchParams.get("make") ?? "").trim().slice(0, 48);
  const year = parseFeedYear(searchParams.get("year"));
  const photosOnlyParam = searchParams.get("photosOnly");
  const photosOnly = photosOnlyParam === "1" || photosOnlyParam === "true";
  const sort = normalizeFeedSort(searchParams.get("sort"));
  const limit = clampFeedLimit(searchParams.get("limit"));

  const qPattern = qRaw.length > 0 ? `%${qRaw.replaceAll("%", "").replaceAll("_", "")}%` : null;

  const [countsRows, topMakesRows] = yield* Effect.all(
    [
      sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE image_url IS NOT NULL AND image_url <> '')::int AS photos
        FROM inventory.vehicle
        WHERE source = ${source}
          AND location_code = ${code}
          AND missing_since_at IS NULL
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CountRow)))),
      sql`
        SELECT make, count(*)::int AS count
        FROM inventory.vehicle
        WHERE source = ${source}
          AND location_code = ${code}
          AND missing_since_at IS NULL
          AND make <> ''
        GROUP BY make
        ORDER BY count DESC, make ASC
        LIMIT 16
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PublicYardMakeCount)))),
    ],
    { concurrency: "unbounded" },
  );

  const counts = countsRows[0] ?? { total: yardCtx.count, photos: 0 };

  const qTerms = qRaw
    ? (qRaw.toLocaleLowerCase("en-US").match(/[a-z0-9]+/gu) ?? []).slice(0, 20)
    : [];

  const compiledQ = qTerms.length > 0 ? compileQueryWords(qTerms) : null;
  const qHasLexemePunctuation = /[./]/u.test(qRaw);

  const qSearchTextNonVin = sql`(
            cast(v.year AS text) || ' ' || v.make || ' ' || v.model || ' ' ||
            coalesce(v.trim, '') || ' ' || coalesce(v.color, '') || ' ' ||
            coalesce(v.engine, '') || ' ' || coalesce(v.stock_number, '')
          )`;

  const qSearchText = sql`(
            ${qSearchTextNonVin} || ' ' ||
            CASE WHEN v.vin LIKE ${VehicleKey.PREFIX + "%"} THEN '' ELSE v.vin END
          )`;

  const buildQueryClause = (useFallback: boolean) => {
    if (qPattern === null) return null;

    if (!compiledQ || compiledQ.exactWords.length === 0) {
      return sql`${qSearchText} ILIKE ${qPattern}`;
    }

    if (useFallback) {
      const dlFallbackGuards = compiledQ.dlUnits
        .filter((unit) => unit.spaced)
        .map((unit) => {
          const extraLetters = Math.max(0, 3 - unit.suffix.length);
          const suffixCode = `${unit.suffix}${extraLetters > 0 ? `[a-z]{0,${extraLetters}}` : ""}`;
          const reverseModelPattern = `(^|[^a-z0-9])${suffixCode}(?:[ -]+class)?[ -]+${unit.digits}([^0-9]|$)`;
          const shortCodePattern = `(^|[^a-z0-9])${suffixCode}([^a-z0-9]|$)`;
          const digitsOnly = `(${unit.digits} | -${unit.digits})`;

          return sql`NOT (
            coalesce(v.model, '') ~* ${reverseModelPattern}
            OR coalesce(v.source_model, '') ~* ${reverseModelPattern}
            OR (
              NOT (
                to_tsvector('simple', coalesce(v.model, '')) @@ to_tsquery('simple', ${digitsOnly})
                OR to_tsvector('simple', coalesce(v.source_model, '')) @@ to_tsquery('simple', ${digitsOnly})
              )
              AND (
                coalesce(v.model, '') ~* ${shortCodePattern}
                OR coalesce(v.source_model, '') ~* ${shortCodePattern}
              )
            )
          )`;
        });

      const wordsCheck = sql`to_tsvector('simple', ${qSearchText}) @@ to_tsquery('simple', ${compiledQ.partialWords.join(" & ")})`;

      return dlFallbackGuards.length > 0
        ? sql`(${wordsCheck} AND ${sql.and(dlFallbackGuards)})`
        : wordsCheck;
    }

    let exactClause;

    if (compiledQ.dlUnits.length > 0) {
      const dlIndices = new Set(compiledQ.dlUnits.map((unit) => unit.index));
      const otherExact = compiledQ.exactWords.filter((_, idx) => !dlIndices.has(idx));

      const dlChecks = compiledQ.dlUnits.map((unit) => {
        const digitsOnly = `(${unit.digits} | -${unit.digits})`;
        const forward = `(${digitsOnly} <-> ${unit.suffix})`;
        const reverse = `(${unit.suffix} <-> ${digitsOnly})`;

        return sql`(
          to_tsvector('simple', ${qSearchText}) @@ to_tsquery('simple', ${unit.joinedExact})
          OR to_tsvector('simple', coalesce(v.source_model, '')) @@ to_tsquery('simple', ${unit.joinedExact})
          OR (
            NOT (to_tsvector('simple', coalesce(v.model, '')) @@ to_tsquery('simple', ${reverse}))
            AND NOT (to_tsvector('simple', coalesce(v.source_model, '')) @@ to_tsquery('simple', ${reverse}))
            AND (
              to_tsvector('simple', coalesce(v.model, '')) @@ to_tsquery('simple', ${forward})
              OR to_tsvector('simple', coalesce(v.source_model, '')) @@ to_tsquery('simple', ${forward})
              OR (
                to_tsvector('simple', coalesce(v.trim, '')) @@ to_tsquery('simple', ${forward})
                AND NOT (to_tsvector('simple', coalesce(v.trim, '')) @@ to_tsquery('simple', ${reverse}))
              )
              OR (
                (to_tsvector('simple', coalesce(v.model, '')) @@ to_tsquery('simple', ${digitsOnly})
                  OR to_tsvector('simple', coalesce(v.source_model, '')) @@ to_tsquery('simple', ${digitsOnly}))
                AND to_tsvector('simple', coalesce(v.trim, '')) @@ to_tsquery('simple', ${unit.suffix})
              )
            )
          )
        )`;
      });

      const parts = [
        ...(otherExact.length > 0
          ? [
              sql`to_tsvector('simple', ${qSearchText}) @@ to_tsquery('simple', ${otherExact.join(" & ")})`,
            ]
          : []),
        ...dlChecks,
      ];

      exactClause = sql.and(parts);
    } else {
      exactClause = sql`to_tsvector('simple', ${qSearchText}) @@ to_tsquery('simple', ${compiledQ.exactWords.join(" & ")})`;
    }

    if (!compiledQ.hasCodeUnit) {
      return sql`(${qSearchText} ILIKE ${qPattern} OR ${exactClause})`;
    }

    if (qHasLexemePunctuation) {
      return sql`(${qSearchTextNonVin} ILIKE ${qPattern} OR (${exactClause}))`;
    }

    return exactClause;
  };

  const baseFilters = [
    sql`v.source = ${source}`,
    sql`v.location_code = ${code}`,
    sql`v.missing_since_at IS NULL`,
    ...(makeRaw ? [sql`lower(v.make) = lower(${makeRaw})`] : []),
    ...(year !== null ? [sql`v.year = ${year}`] : []),
    ...(photosOnly ? [sql`v.image_url IS NOT NULL AND v.image_url <> ''`] : []),
  ];

  const exactQueryClause = buildQueryClause(false);
  const filterSql = sql.and([...baseFilters, ...(exactQueryClause ? [exactQueryClause] : [])]);

  const hasFallback =
    compiledQ !== null &&
    compiledQ.partialWords.some((word, index) => word !== compiledQ.exactWords[index]);

  const effectiveLastSeen = effectiveLastSeenAtSql(sql, "v", "y");

  const orderSql = Match.value(sort).pipe(
    Match.when(
      "year_desc",
      () =>
        sql`ORDER BY v.year DESC, CASE WHEN v.image_url IS NOT NULL AND v.image_url <> '' THEN 0 ELSE 1 END ASC, ${effectiveLastSeen} DESC`,
    ),
    Match.when(
      "year_asc",
      () =>
        sql`ORDER BY v.year ASC, CASE WHEN v.image_url IS NOT NULL AND v.image_url <> '' THEN 0 ELSE 1 END ASC, ${effectiveLastSeen} DESC`,
    ),
    Match.when(
      "newest",
      () =>
        sql`ORDER BY CASE WHEN v.image_url IS NOT NULL AND v.image_url <> '' THEN 0 ELSE 1 END ASC, coalesce(v.observed_arrival_at, v.first_seen_at) DESC, v.year DESC`,
    ),
    Match.exhaustive,
  );

  const runFilteredQuery = (whereSql: ReturnType<typeof sql.and>) =>
    Effect.all(
      [
        sql`
          SELECT count(*)::int AS matched
          FROM inventory.vehicle v
          WHERE ${whereSql}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(MatchedRow)))),
        sql`
          SELECT
            v.vin,
            v.year,
            v.make,
            v.model,
            v.trim,
            v.engine,
            v.transmission,
            v.color,
            v.stock_number,
            v.image_url,
            v.section,
            v."row",
            v.space,
            coalesce(v.observed_arrival_at, v.first_seen_at)::double precision AS added_at,
            v.details_url
          FROM inventory.vehicle v
          JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
          WHERE ${whereSql}
          ${orderSql}
          LIMIT ${limit}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(VehicleDbRow)))),
      ],
      { concurrency: "unbounded" },
    );

  let [matchedRows, vehicleDbRows] = yield* runFilteredQuery(filterSql);

  if ((matchedRows[0]?.matched ?? 0) === 0 && hasFallback) {
    const fallbackQueryClause = buildQueryClause(true);

    if (fallbackQueryClause) {
      [matchedRows, vehicleDbRows] = yield* runFilteredQuery(
        sql.and([...baseFilters, fallbackQueryClause]),
      );
    }
  }

  const vehicles: PublicYardVehicle[] = vehicleDbRows.map((v) => {
    const photos = resolvePublicPhotoUrls(v.image_url);

    return {
      vin: VehicleKey.displayVin(v.vin),
      year: v.year,
      make: v.make,
      model: v.model,
      trim: v.trim,
      engine: v.engine,
      transmission: v.transmission,
      color: v.color,
      stockNumber: v.stock_number,
      photoUrl: photos.photoUrl,
      photoFallbackUrl: photos.photoFallbackUrl,
      section: v.section,
      row: v.row,
      space: v.space,
      addedAt: v.added_at,
      detailsUrl: resolvePublicDetailsUrl(v.details_url),
    };
  });

  const nowMs = yield* Clock.currentTimeMillis;

  const payload: PublicYardFeed = {
    yard: {
      slug: yardCtx.path.slug,
      name: yardCtx.name,
      address: yardCtx.address,
      city: yardCtx.city,
      state: yardCtx.state,
      postalCode: yardCtx.postalCode,
      phone: yardCtx.phone,
      hours: null,
      service: yardCtx.service,
      mapsUrl: yardCtx.mapsUrl,
      appleMapsUrl: yardCtx.appleMapsUrl,
      vehicleCount: counts.total,
      photoCount: counts.photos,
      topMakes: topMakesRows,
      updatedAt: yardCtx.publishedAt,
      jyiUrl: SITE_ORIGIN + yardCtx.path.href,
    },
    vehicles,
    meta: {
      matchedCount: matchedRows[0]?.matched ?? vehicles.length,
      limit,
      query: qRaw.length > 0 ? qRaw : null,
      make: makeRaw.length > 0 ? makeRaw : null,
      year,
      photosOnly,
      sort,
      generatedAt: new Date(nowMs).toISOString(),
    },
  };

  return yield* HttpServerResponse.json(payload, {
    headers: {
      ...PUBLIC_YARD_FEED_CORS_HEADERS,
      "cache-control": PUBLIC_YARD_FEED_CACHE_CONTROL,
    },
  });
});
