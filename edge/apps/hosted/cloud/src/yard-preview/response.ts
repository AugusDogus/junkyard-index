import {
  YardPreviewMakeCount,
  YardPreviewPayload,
  YardPreviewVehicle,
} from "@junkyard-index/hosted-cloud-web/yard-preview";
import { Clock, Effect, Match, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { StoredYardContext } from "../yard/stored-context.ts";
import { YardPreviewAudits } from "./audits.ts";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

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

export function parseYardPreviewSlug(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix)) return null;

  const raw = pathname.slice(prefix.length);

  if (!raw || raw.includes("/")) return null;

  const decodedOpt = Option.liftThrowable(decodeURIComponent)(raw);

  if (Option.isNone(decodedOpt)) return null;

  const decoded = decodedOpt.value.trim().toLowerCase();

  return SLUG_RE.test(decoded) ? decoded : null;
}

function normalizeSort(raw: string | null): "newest" | "year_desc" | "year_asc" {
  if (raw === "year_desc") return "year_desc";

  if (raw === "year_asc") return "year_asc";

  return "newest";
}

function parseYearBound(raw: string | null): number | null {
  if (!raw) return null;

  const trimmed = raw.trim();

  if (!/^\d{4}$/u.test(trimmed)) return null;

  const year = Number(trimmed);

  return year >= 1900 && year <= 2035 ? year : null;
}

export const readYardPreview = Effect.fnUntraced(function* (
  slug: string,
  searchParams: URLSearchParams,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const sql = yield* SqlClient.SqlClient;

  const contextRows = yield* Schema.decodeUnknownEffect(Schema.Array(ContextRow))(
    yield* sql`
      SELECT source, code, context
      FROM inventory.current_yard_context
      WHERE context #>> '{yard,path,slug}' = ${slug}
      LIMIT 1
    `,
  );

  const found = contextRows[0];

  if (!found) {
    const payload: YardPreviewPayload = { kind: "not-found" };

    return yield* HttpServerResponse.json(payload, {
      status: 404,
      headers: {
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  const yardCtx = found.context.yard;
  const source = found.source;
  const code = found.code;

  const qRaw = (searchParams.get("q") ?? "").trim().slice(0, 80);
  const makeRaw = (searchParams.get("make") ?? "").trim().slice(0, 48);
  const photosOnly = searchParams.get("photosOnly") === "1";
  const yearMin = parseYearBound(searchParams.get("yearMin"));
  const yearMax = parseYearBound(searchParams.get("yearMax"));
  const sort = normalizeSort(searchParams.get("sort"));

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
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(YardPreviewMakeCount)))),
    ],
    { concurrency: "unbounded" },
  );

  const counts = countsRows[0] ?? { total: yardCtx.count, photos: 0 };

  const filterSql = sql.and([
    sql`source = ${source}`,
    sql`location_code = ${code}`,
    sql`missing_since_at IS NULL`,
    ...(makeRaw ? [sql`lower(make) = lower(${makeRaw})`] : []),
    ...(photosOnly ? [sql`image_url IS NOT NULL AND image_url <> ''`] : []),
    ...(yearMin !== null ? [sql`year >= ${yearMin}`] : []),
    ...(yearMax !== null ? [sql`year <= ${yearMax}`] : []),
    ...(qPattern !== null
      ? [
          sql`(
            cast(year AS text) || ' ' || make || ' ' || model || ' ' ||
            coalesce(trim, '') || ' ' || coalesce(color, '') || ' ' ||
            coalesce(engine, '') || ' ' || coalesce(stock_number, '') || ' ' || vin
          ) ILIKE ${qPattern}`,
        ]
      : []),
  ]);

  const orderSql = Match.value(sort).pipe(
    Match.when(
      "year_desc",
      () =>
        sql`ORDER BY year DESC, CASE WHEN image_url IS NOT NULL AND image_url <> '' THEN 0 ELSE 1 END ASC, last_seen_at DESC`,
    ),
    Match.when(
      "year_asc",
      () =>
        sql`ORDER BY year ASC, CASE WHEN image_url IS NOT NULL AND image_url <> '' THEN 0 ELSE 1 END ASC, last_seen_at DESC`,
    ),
    Match.when(
      "newest",
      () =>
        sql`ORDER BY CASE WHEN image_url IS NOT NULL AND image_url <> '' THEN 0 ELSE 1 END ASC, coalesce(observed_arrival_at, first_seen_at) DESC, year DESC`,
    ),
    Match.exhaustive,
  );

  const [matchedRows, vehicleDbRows] = yield* Effect.all(
    [
      sql`
        SELECT count(*)::int AS matched
        FROM inventory.vehicle
        WHERE ${filterSql}
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(MatchedRow)))),
      sql`
        SELECT
          vin,
          year,
          make,
          model,
          trim,
          engine,
          transmission,
          color,
          stock_number,
          image_url,
          section,
          "row",
          space,
          coalesce(observed_arrival_at, first_seen_at)::double precision AS added_at,
          details_url
        FROM inventory.vehicle
        WHERE ${filterSql}
        ${orderSql}
        LIMIT 60
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(VehicleDbRow)))),
    ],
    { concurrency: "unbounded" },
  );

  const vehicles: YardPreviewVehicle[] = vehicleDbRows.map((v) => ({
    vin: v.vin,
    year: v.year,
    make: v.make,
    model: v.model,
    trim: v.trim,
    engine: v.engine,
    transmission: v.transmission,
    color: v.color,
    stockNumber: v.stock_number,
    imageUrl: v.image_url,
    section: v.section,
    row: v.row,
    space: v.space,
    addedAt: v.added_at,
    detailsUrl: v.details_url,
  }));

  const audit = YardPreviewAudits.bySlug(slug);
  const finishedAt = yield* Clock.currentTimeMillis;

  const payload: YardPreviewPayload = {
    kind: "ready",
    yard: {
      slug: yardCtx.path.slug,
      source: yardCtx.source,
      code: yardCtx.code,
      name: yardCtx.name,
      city: yardCtx.city,
      state: yardCtx.state,
      address: yardCtx.address,
      postalCode: yardCtx.postalCode,
      phone: yardCtx.phone,
      service: yardCtx.service,
      mapsUrl: yardCtx.mapsUrl,
      appleMapsUrl: yardCtx.appleMapsUrl,
      currentWebsiteUrl: audit?.currentSiteUrl ?? yardCtx.website?.href ?? null,
      feedWebsiteUrl: yardCtx.website?.href ?? null,
      activeCount: counts.total,
      photoCount: counts.photos,
      publishedAt: yardCtx.publishedAt,
      jyiPath: yardCtx.path.href,
    },
    audit,
    topMakes: topMakesRows,
    vehicles,
    matchedCount: matchedRows[0]?.matched ?? vehicles.length,
    serverQueryMs: Math.max(1, finishedAt - startedAt),
  };

  return yield* HttpServerResponse.json(payload, {
    headers: {
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
});
