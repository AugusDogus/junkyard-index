import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import {
  DAY_MS,
  HOUR_MS,
  OUTAGE_STALE_AFTER_HOURS,
  SELF_SERVICE_HIDE_AFTER_DAYS,
  FULL_SERVICE_HIDE_AFTER_DAYS,
  STALE_LABEL_AFTER_MS,
} from "@junkyard-index/inventory/yard-freshness";
import { Clock, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { assetPublisherSession } from "../scripts/asset-publisher-session.ts";
import { readSiteCatalog } from "./site-catalog.ts";

export const SITE_CATALOG_CACHE_FORMAT_VERSION = 1 as const;
export const SITE_CATALOG_CACHE_PREFIX = "site-catalog-cache/v1/";
export const SITE_CATALOG_CACHE_RETENTION_SECONDS = 60 * 60 * 24 * 7;

const DEFAULT_PROJECTION_ENTRYPOINTS = [
  "apps/hosted/cloud/src/site-catalog.ts",
  "apps/hosted/cloud/src/site-catalog-cache.ts",
] as const;

type SiteCatalog = Effect.Success<typeof readSiteCatalog>;

const SerializedSiteCatalog = Schema.Struct({
  landing: Schema.String,
  carSitemap: Schema.String,
  modelCatalog: Schema.String,
  makes: Schema.String,
  board: Schema.String,
  chains: Schema.String,
  regions: Schema.String,
});

type SerializedSiteCatalog = typeof SerializedSiteCatalog.Type;

const SiteCatalogWatermarkRow = Schema.Struct({
  crawlPubCount: Schema.Int,
  crawlPubCommittedCount: Schema.Int,
  crawlPubMaxCommittedAt: Schema.Number,
  crawlPubMaxStartedAt: Schema.Number,
  crawlPubAcceptedSum: Schema.Number,
  censusCount: Schema.Int,
  censusMaxCommittedAt: Schema.Number,
  censusMaxPublishedAt: Schema.Number,
  yardCount: Schema.Int,
  yardMaxUpdatedAt: Schema.Number,
  yardDigest: Schema.String,
  yardContextCheckDigest: Schema.String,
  stale36hCount: Schema.Int,
  stale3dCount: Schema.Int,
  stale14dCount: Schema.Int,
  stale30dCount: Schema.Int,
  visStale36hCount: Schema.Int,
  visStale3dCount: Schema.Int,
  visStale14dCount: Schema.Int,
  visStale30dCount: Schema.Int,
  baselineCount: Schema.Int,
  baselineMaxAt: Schema.Number,
  visibilityCapturedAt: Schema.Number,
  visibilityDigest: Schema.String,
  carSitemapCapturedAt: Schema.Number,
  carSitemapPublishedAt: Schema.Number,
  carSitemapSeq: Schema.Number,
  carSitemapSha: Schema.String,
  carSitemapHistoryMd5: Schema.String,
  modelPubCapturedAt: Schema.Number,
  modelPubCount: Schema.Int,
  modelPubRoutesMd5: Schema.String,
  directorySitemapDigest: Schema.String,
  nativeYardDirAt: Schema.Number,
  yardPagePubAt: Schema.Number,
  yardPagePubSha: Schema.String,
});

const SiteCatalogWatermark = Schema.Struct({
  ...SiteCatalogWatermarkRow.fields,
  utcDay: Schema.Int,
});

type SiteCatalogWatermark = typeof SiteCatalogWatermark.Type;

const SiteCatalogCacheEnvelope = Schema.Struct({
  formatVersion: Schema.Literal(SITE_CATALOG_CACHE_FORMAT_VERSION),
  projectionSha256: Schema.NonEmptyString,
  watermarkSha256: Schema.NonEmptyString,
  payloadSha256: Schema.NonEmptyString,
  catalog: SerializedSiteCatalog,
});

const SiteCatalogCacheEnvelopeJson = Schema.fromJsonString(SiteCatalogCacheEnvelope);

export class SiteCatalogCacheError extends Schema.TaggedError<SiteCatalogCacheError>()(
  "SiteCatalogCacheError",
  {
    reason: Schema.String,
    message: Schema.String,
  },
) {}

export interface SiteCatalogCacheStore {
  readonly get: (key: string) => Effect.Effect<Uint8Array | null, SiteCatalogCacheError>;
  readonly put: (
    key: string,
    body: Uint8Array<ArrayBuffer>,
    overwrite: boolean,
  ) => Effect.Effect<void, SiteCatalogCacheError>;
}

type SiteCatalogReadOutcome =
  | {
      readonly source: "r2_cache";
      readonly reason: "cache_hit";
      readonly key: string;
      readonly watermarkMs: number;
      readonly catalog: SerializedSiteCatalog;
    }
  | {
      readonly source: "database";
      readonly reason:
        | "cache_disabled"
        | "watermark_failed"
        | "r2_read_failed"
        | "cache_miss"
        | "cache_invalid";
      readonly key: string | null;
      readonly watermarkMs: number | null;
      readonly catalog: SerializedSiteCatalog;
    };

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;

  if (a > b) return 1;

  return 0;
}

export function serializeSiteCatalog(catalog: SiteCatalog): SerializedSiteCatalog {
  return {
    landing: JSON.stringify(catalog.landing),
    carSitemap: JSON.stringify(catalog.carSitemap),
    modelCatalog: catalog.modelCatalog,
    makes: JSON.stringify(catalog.makes),
    board: JSON.stringify(catalog.board),
    chains: JSON.stringify(catalog.chains),
    regions: JSON.stringify(catalog.regions),
  };
}

export function hashSerializedSiteCatalog(catalog: SerializedSiteCatalog): string {
  return sha256Hex(
    JSON.stringify([
      catalog.landing,
      catalog.carSitemap,
      catalog.modelCatalog,
      catalog.makes,
      catalog.board,
      catalog.chains,
      catalog.regions,
    ]),
  );
}

export function siteCatalogCacheKey(
  formatVersion: number,
  projectionSha256: string,
  watermarkSha256: string,
): string {
  const digest = sha256Hex(JSON.stringify([formatVersion, projectionSha256, watermarkSha256]));

  return `${SITE_CATALOG_CACHE_PREFIX}${digest}.json.gz`;
}

export function encodeSiteCatalogSnapshot(
  projectionSha256: string,
  watermarkSha256: string,
  catalog: SerializedSiteCatalog,
): Uint8Array<ArrayBuffer> {
  const envelope: typeof SiteCatalogCacheEnvelope.Type = {
    formatVersion: SITE_CATALOG_CACHE_FORMAT_VERSION,
    projectionSha256,
    watermarkSha256,
    payloadSha256: hashSerializedSiteCatalog(catalog),
    catalog,
  };

  const compressed = gzipSync(Buffer.from(JSON.stringify(envelope), "utf8"));
  const out = new Uint8Array(new ArrayBuffer(compressed.byteLength));
  out.set(compressed);

  return out;
}

export const decodeSiteCatalogSnapshot = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  expectedProjectionSha256: string,
  expectedWatermarkSha256: string,
) {
  const text = yield* Effect.try({
    try: () => gunzipSync(bytes).toString("utf8"),
    catch: () =>
      new SiteCatalogCacheError({
        reason: "gunzip_failed",
        message: "Site catalog cache snapshot is not valid gzip data.",
      }),
  });

  const envelope = yield* Schema.decodeUnknownEffect(SiteCatalogCacheEnvelopeJson)(text).pipe(
    Effect.mapError(
      () =>
        new SiteCatalogCacheError({
          reason: "invalid_envelope",
          message: "Site catalog cache snapshot failed format version or schema validation.",
        }),
    ),
  );

  if (envelope.projectionSha256 !== expectedProjectionSha256) {
    return yield* new SiteCatalogCacheError({
      reason: "projection_mismatch",
      message: "Site catalog cache snapshot projectionSha256 does not match the current build.",
    });
  }

  if (envelope.watermarkSha256 !== expectedWatermarkSha256) {
    return yield* new SiteCatalogCacheError({
      reason: "watermark_mismatch",
      message: "Site catalog cache snapshot watermarkSha256 does not match the database watermark.",
    });
  }

  if (hashSerializedSiteCatalog(envelope.catalog) !== envelope.payloadSha256) {
    return yield* new SiteCatalogCacheError({
      reason: "payload_sha256_mismatch",
      message: "Site catalog cache snapshot payloadSha256 failed integrity verification.",
    });
  }

  return envelope.catalog;
});

/**
 * Deterministic SHA-256 over the catalog projection TypeScript import closure so
 * any code change to catalog queries or projection logic invalidates cached snapshots.
 */
export function computeSiteCatalogProjectionSha256(
  rootDir?: string,
  entrypoints: readonly string[] = DEFAULT_PROJECTION_ENTRYPOINTS,
): string {
  const root = realpathSync(rootDir ?? resolve(import.meta.dirname, "../../../.."));
  const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
  const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });
  const visited = new Set<string>();
  const queue = [...entrypoints];

  for (let rel = queue.pop(); rel !== undefined; rel = queue.pop()) {
    if (visited.has(rel)) continue;
    visited.add(rel);

    if (!/\.[cm]?[jt]sx?$/u.test(rel)) continue;
    const full = resolve(root, rel);
    const source = readFileSync(full, "utf8");
    const transpiler = rel.endsWith("x") ? tsxTranspiler : tsTranspiler;

    for (const { path: specifier } of transpiler.scanImports(source)) {
      if (/^(node|bun|cloudflare):/u.test(specifier)) continue;

      let target: string;

      try {
        target = realpathSync(Bun.resolveSync(specifier, dirname(full)));
      } catch {
        continue;
      }

      if (target.startsWith(`${root}/`) && !target.includes("/node_modules/")) {
        queue.push(target.slice(root.length + 1));
      }
    }
  }

  const hash = createHash("sha256");

  for (const rel of [...visited].sort(compareLex)) {
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(resolve(root, rel)));
    hash.update("\0");
  }

  return hash.digest("hex");
}

/**
 * Single fast metadata-only SQL watermark (zero `inventory.vehicle` scans)
 * capturing every publication, yard, visibility, baseline, sitemap, and
 * freshness-threshold boundary that affects `readSiteCatalog`.
 */
export const readSiteCatalogWatermark = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const utcDay = Math.floor(now / DAY_MS);
  const stale36h = now - OUTAGE_STALE_AFTER_HOURS * HOUR_MS;
  const stale3d = now - STALE_LABEL_AFTER_MS;
  const stale14d = now - SELF_SERVICE_HIDE_AFTER_DAYS * DAY_MS;
  const stale30d = now - FULL_SERVICE_HIDE_AFTER_DAYS * DAY_MS;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Tuple([SiteCatalogWatermarkRow]))(
    yield* sql`
      WITH crawl_pub AS (
        SELECT
          count(*)::int AS total,
          count(committed_at)::int AS committed,
          coalesce(max(committed_at), 0)::float8 AS max_committed_at,
          coalesce(max(started_at), 0)::float8 AS max_started_at,
          coalesce(sum(accepted), 0)::float8 AS accepted_sum
        FROM inventory.crawl_publication
      ),
      crawl_pub_by_yard AS (
        SELECT source, yard, max(committed_at) AS pub_at
        FROM inventory.crawl_publication
        WHERE committed_at IS NOT NULL
        GROUP BY source, yard
      ),
      census AS (
        SELECT
          count(*)::int AS total,
          coalesce(max((receipt->>'committedAt')::bigint), 0)::float8 AS max_committed_at,
          coalesce(max((plan#>>'{ordinaryClock,publishedAt}')::bigint), 0)::float8 AS max_published_at
        FROM inventory.source_census
        WHERE receipt IS NOT NULL
      ),
      yard_agg AS (
        SELECT
          count(*)::int AS total,
          coalesce(max(updated_at), 0)::float8 AS max_updated_at,
          md5(coalesce(string_agg(
            concat_ws(E'\x1f', source, code, name, coalesce(operator, ''), coalesce(address, ''),
              city, state, coalesce(postal_code, ''), coalesce(lat::text, ''), coalesce(lng::text, ''),
              coalesce(website_url, ''), coalesce(phone, ''), coalesce(email, ''), updated_at::text),
            E'\x1e' ORDER BY source COLLATE "C", code COLLATE "C"
          ), '')) AS digest
        FROM inventory.yard
      ),
      yard_ctx AS MATERIALIZED (
        SELECT source, code, NULLIF(context #>> '{yard,check,at}', '')::bigint AS ctx_at
        FROM inventory.current_yard_context
      ),
      yard_ctx_agg AS (
        SELECT
          md5(coalesce(string_agg(
            source || ':' || code || ':' || coalesce(ctx_at::text, ''),
            '|' ORDER BY source COLLATE "C", code COLLATE "C"
          ), '')) AS digest
        FROM yard_ctx
      ),
      yard_clocks AS (
        SELECT
          count(*) FILTER (WHERE effective_at IS NULL OR effective_at < ${stale36h})::int AS stale_36h,
          count(*) FILTER (WHERE effective_at IS NULL OR effective_at <= ${stale3d})::int AS stale_3d,
          count(*) FILTER (WHERE effective_at IS NULL OR effective_at <= ${stale14d})::int AS stale_14d,
          count(*) FILTER (WHERE effective_at IS NULL OR effective_at <= ${stale30d})::int AS stale_30d
        FROM (
          SELECT greatest(p.pub_at, nullif(y.updated_at, 0), c.ctx_at) AS effective_at
          FROM inventory.yard y
          LEFT JOIN crawl_pub_by_yard p ON (p.source, p.yard) = (y.source, y.code)
          LEFT JOIN yard_ctx c ON (c.source, c.code) = (y.source, y.code)
        ) t
      ),
      vis_pub_clocks AS (
        SELECT
          count(*) FILTER (WHERE pub_at IS NULL OR pub_at < ${stale36h})::int AS stale_36h,
          count(*) FILTER (WHERE pub_at IS NULL OR pub_at <= ${stale3d})::int AS stale_3d,
          count(*) FILTER (WHERE pub_at IS NULL OR pub_at <= ${stale14d})::int AS stale_14d,
          count(*) FILTER (WHERE pub_at IS NULL OR pub_at <= ${stale30d})::int AS stale_30d
        FROM inventory.search_visibility sv,
          LATERAL jsonb_array_elements(sv.publications) AS p(entry),
          LATERAL (SELECT NULLIF(p.entry->>'publishedAt', '')::bigint AS pub_at) t
        WHERE sv.singleton
      ),
      baseline AS (
        SELECT count(*)::int AS total, coalesce(max(established_at), 0)::float8 AS max_at
        FROM inventory.yard_arrival_baseline
      ),
      vis AS (
        SELECT captured_at::float8 AS captured_at,
          md5(owner_hidden::text || '|' || publications::text) AS digest
        FROM inventory.search_visibility WHERE singleton
      ),
      sitemap AS (
        SELECT coalesce(captured_at, 0)::float8 AS captured_at,
          coalesce(last_published_at, 0)::float8 AS published_at,
          coalesce(projection_sequence, 0)::float8 AS seq,
          coalesce(capture_sha256, '') AS sha,
          coalesce(md5(coalesce(make_catalog->'history', 'null'::jsonb)::text), '') AS history_md5
        FROM inventory.car_sitemap WHERE singleton
      ),
      model_pub AS (
        SELECT coalesce(captured_at, 0)::float8 AS captured_at,
          coalesce(page_count, 0)::int AS page_count,
          coalesce(md5(routes::text), '') AS routes_md5
        FROM inventory.model_publication WHERE singleton
      ),
      dir_sitemap AS (
        SELECT coalesce(md5(string_agg(
          kind || ':' || captured_at::text || ':' || projection_sequence::text || ':' || capture_sha256,
          '|' ORDER BY kind
        )), '') AS digest
        FROM inventory.directory_sitemap
      ),
      native_dir AS (
        SELECT coalesce(committed_at, 0)::float8 AS committed_at
        FROM inventory.native_yard_directory WHERE singleton
      ),
      yard_page_pub AS (
        SELECT coalesce(captured_at, 0)::float8 AS captured_at,
          coalesce(context_sha256, '') AS sha
        FROM inventory.yard_page_publication WHERE singleton
      )
      SELECT
        crawl_pub.total AS "crawlPubCount",
        crawl_pub.committed AS "crawlPubCommittedCount",
        crawl_pub.max_committed_at AS "crawlPubMaxCommittedAt",
        crawl_pub.max_started_at AS "crawlPubMaxStartedAt",
        crawl_pub.accepted_sum AS "crawlPubAcceptedSum",
        census.total AS "censusCount",
        census.max_committed_at AS "censusMaxCommittedAt",
        census.max_published_at AS "censusMaxPublishedAt",
        yard_agg.total AS "yardCount",
        yard_agg.max_updated_at AS "yardMaxUpdatedAt",
        yard_agg.digest AS "yardDigest",
        yard_ctx_agg.digest AS "yardContextCheckDigest",
        yard_clocks.stale_36h AS "stale36hCount",
        yard_clocks.stale_3d AS "stale3dCount",
        yard_clocks.stale_14d AS "stale14dCount",
        yard_clocks.stale_30d AS "stale30dCount",
        vis_pub_clocks.stale_36h AS "visStale36hCount",
        vis_pub_clocks.stale_3d AS "visStale3dCount",
        vis_pub_clocks.stale_14d AS "visStale14dCount",
        vis_pub_clocks.stale_30d AS "visStale30dCount",
        baseline.total AS "baselineCount",
        baseline.max_at AS "baselineMaxAt",
        coalesce(vis.captured_at, 0)::float8 AS "visibilityCapturedAt",
        coalesce(vis.digest, '') AS "visibilityDigest",
        coalesce(sitemap.captured_at, 0)::float8 AS "carSitemapCapturedAt",
        coalesce(sitemap.published_at, 0)::float8 AS "carSitemapPublishedAt",
        coalesce(sitemap.seq, 0)::float8 AS "carSitemapSeq",
        coalesce(sitemap.sha, '') AS "carSitemapSha",
        coalesce(sitemap.history_md5, '') AS "carSitemapHistoryMd5",
        coalesce(model_pub.captured_at, 0)::float8 AS "modelPubCapturedAt",
        coalesce(model_pub.page_count, 0)::int AS "modelPubCount",
        coalesce(model_pub.routes_md5, '') AS "modelPubRoutesMd5",
        dir_sitemap.digest AS "directorySitemapDigest",
        coalesce(native_dir.committed_at, 0)::float8 AS "nativeYardDirAt",
        coalesce(yard_page_pub.captured_at, 0)::float8 AS "yardPagePubAt",
        coalesce(yard_page_pub.sha, '') AS "yardPagePubSha"
      FROM crawl_pub
      CROSS JOIN census
      CROSS JOIN yard_agg
      CROSS JOIN yard_ctx_agg
      CROSS JOIN yard_clocks
      CROSS JOIN vis_pub_clocks
      CROSS JOIN baseline
      CROSS JOIN dir_sitemap
      LEFT JOIN vis ON true
      LEFT JOIN sitemap ON true
      LEFT JOIN model_pub ON true
      LEFT JOIN native_dir ON true
      LEFT JOIN yard_page_pub ON true
    `,
  );

  const watermark: SiteCatalogWatermark = { ...row, utcDay };
  const watermarkSha256 = sha256Hex(JSON.stringify(watermark));

  return { watermark, watermarkSha256 };
});

export const openR2SiteCatalogCacheStore = Effect.fnUntraced(function* (
  accountId: string,
  bucket: string,
) {
  const client = yield* assetPublisherSession(accountId, bucket, "site-catalog-cache").pipe(
    Effect.provide(CredentialsFromEnv),
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError(
      (error) =>
        new SiteCatalogCacheError({
          reason: "session_unavailable",
          message: error.message,
        }),
    ),
  );

  const store: SiteCatalogCacheStore = {
    get: (key) =>
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(client.presign(key, { method: "GET", expiresIn: 120 }), {
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          });

          if (response.status === 404) return null;

          if (!response.ok) {
            throw new Error(`R2 GET ${key} returned HTTP ${response.status}.`);
          }

          return new Uint8Array(await response.arrayBuffer());
        },
        catch: (cause) =>
          new SiteCatalogCacheError({
            reason: "r2_get_failed",
            message: String(cause),
          }),
      }),

    put: (key, body, overwrite) =>
      Effect.tryPromise({
        try: async () => {
          const headers = overwrite
            ? { "content-type": "application/gzip" }
            : { "content-type": "application/gzip", "if-none-match": "*" };

          const response = await fetch(
            client.presign(key, { method: "PUT", expiresIn: 120, type: "application/gzip" }),
            {
              method: "PUT",
              body,
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(60_000),
            },
          );

          if (!response.ok && (overwrite || response.status !== 412)) {
            throw new Error(`R2 PUT ${key} returned HTTP ${response.status}.`);
          }
        },
        catch: (cause) =>
          new SiteCatalogCacheError({
            reason: "r2_put_failed",
            message: String(cause),
          }),
      }),
  };

  return store;
});

const writeThroughSnapshot = (
  store: SiteCatalogCacheStore,
  key: string,
  projectionSha256: string,
  expectedWatermarkSha256: string,
  catalog: SerializedSiteCatalog,
  overwrite: boolean,
) =>
  Effect.gen(function* () {
    const after = yield* readSiteCatalogWatermark.pipe(
      Effect.map((result) => result.watermarkSha256),
      Effect.catch(() => Effect.succeed<string | null>(null)),
    );

    if (after !== expectedWatermarkSha256) {
      yield* Effect.logInfo(
        "Skipped site catalog R2 write-through because database watermark advanced during read",
        { key },
      );

      return;
    }

    const encoded = encodeSiteCatalogSnapshot(projectionSha256, expectedWatermarkSha256, catalog);

    yield* store.put(key, encoded, overwrite).pipe(
      Effect.tap(() =>
        Effect.logInfo("Wrote site catalog snapshot to R2 cache", {
          key,
          compressedBytes: encoded.byteLength,
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog R2 cache write-through failed; continuing with DB catalog",
          {
            key,
            reason: error.reason,
            message: error.message,
          },
        ),
      ),
    );
  });

/**
 * Reads the static site catalog through the write-through R2 cache when
 * available, validating `formatVersion`, `projectionSha256`, `watermarkSha256`,
 * and `payloadSha256`. Any cache miss, mismatch, or R2 failure falls back
 * cleanly to `readCatalog` against Postgres.
 */
export const readCachedSiteCatalog = <E, R>(
  store: SiteCatalogCacheStore | null,
  projectionSha256: string,
  readCatalog: Effect.Effect<SiteCatalog, E, R>,
): Effect.Effect<SiteCatalogReadOutcome, E, R | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (store === null) {
      const catalog = serializeSiteCatalog(yield* readCatalog);

      return {
        source: "database" as const,
        reason: "cache_disabled" as const,
        key: null,
        watermarkMs: null,
        catalog,
      };
    }

    const watermarkStart = performance.now();

    const watermarkResult = yield* readSiteCatalogWatermark.pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog watermark query failed; falling back to direct database read",
          { error: String(error) },
        ).pipe(Effect.as({ ok: false as const })),
      ),
    );

    const watermarkMs = Math.round((performance.now() - watermarkStart) * 100) / 100;

    if (!watermarkResult.ok) {
      const catalog = serializeSiteCatalog(yield* readCatalog);

      return {
        source: "database" as const,
        reason: "watermark_failed" as const,
        key: null,
        watermarkMs,
        catalog,
      };
    }

    const { watermarkSha256 } = watermarkResult.value;

    const key = siteCatalogCacheKey(
      SITE_CATALOG_CACHE_FORMAT_VERSION,
      projectionSha256,
      watermarkSha256,
    );

    const fetched = yield* store.get(key).pipe(
      Effect.map((bytes) => ({ ok: true as const, bytes })),
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog R2 cache read failed; falling back to direct database read",
          {
            key,
            reason: error.reason,
            message: error.message,
          },
        ).pipe(Effect.as({ ok: false as const })),
      ),
    );

    if (!fetched.ok) {
      const catalog = serializeSiteCatalog(yield* readCatalog);
      yield* writeThroughSnapshot(store, key, projectionSha256, watermarkSha256, catalog, false);

      return {
        source: "database" as const,
        reason: "r2_read_failed" as const,
        key,
        watermarkMs,
        catalog,
      };
    }

    if (fetched.bytes === null) {
      yield* Effect.logInfo("Site catalog R2 cache miss; reading catalog from database", {
        key,
        watermarkMs,
      });

      const catalog = serializeSiteCatalog(yield* readCatalog);
      yield* writeThroughSnapshot(store, key, projectionSha256, watermarkSha256, catalog, false);

      return {
        source: "database" as const,
        reason: "cache_miss" as const,
        key,
        watermarkMs,
        catalog,
      };
    }

    const decoded = yield* decodeSiteCatalogSnapshot(
      fetched.bytes,
      projectionSha256,
      watermarkSha256,
    ).pipe(
      Effect.map((catalog) => ({ ok: true as const, catalog })),
      Effect.catch((error) =>
        Effect.logWarning(
          "Site catalog R2 cache snapshot failed validation; falling back to database",
          {
            key,
            reason: error.reason,
            message: error.message,
          },
        ).pipe(Effect.as({ ok: false as const })),
      ),
    );

    if (decoded.ok) {
      yield* Effect.logInfo("Site catalog R2 cache hit; skipped full database catalog scan", {
        key,
        watermarkMs,
        compressedBytes: fetched.bytes.byteLength,
      });

      return {
        source: "r2_cache" as const,
        reason: "cache_hit" as const,
        key,
        watermarkMs,
        catalog: decoded.catalog,
      };
    }

    const catalog = serializeSiteCatalog(yield* readCatalog);
    yield* writeThroughSnapshot(store, key, projectionSha256, watermarkSha256, catalog, true);

    return {
      source: "database" as const,
      reason: "cache_invalid" as const,
      key,
      watermarkMs,
      catalog,
    };
  });
