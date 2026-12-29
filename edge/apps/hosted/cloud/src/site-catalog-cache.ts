import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { LandingPage } from "@junkyard-index/inventory/landing-page";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { MakeRoutes } from "@junkyard-index/inventory/make-route";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Clock, Duration, Effect, Option, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { assetPublisherSession } from "../scripts/asset-publisher-session.ts";
import { CarSitemap } from "./car-sitemap.ts";
import { PAGE_CACHE_PREFIX } from "./infrastructure/published-snapshot-cache.ts";
import { readSiteCatalog } from "./site-catalog.ts";

export interface SiteCatalogCacheStore {
  readonly get: (key: string) => Effect.Effect<Uint8Array | null, string>;
  readonly put: (key: string, body: Uint8Array) => Effect.Effect<void, string>;
}

const DIR = `${realpathSync(resolve(import.meta.dirname, "../../../.."))}/`;
const here = (f: string) => resolve(import.meta.dirname, f);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const WatermarkRows = Schema.Array(Schema.Struct({ watermark: Schema.NonEmptyString }));
let codeHashMemo: string | null = null;

const decodeSnapshot = Schema.decodeUnknownOption(
  Schema.Struct({
    version: Schema.Literal(1),
    key: Schema.NonEmptyString,
    catalog: Schema.Struct({
      chains: ChainPages,
      regions: RegionPages,
      board: MakeBoard,
      makes: Schema.Struct({ pages: MakePages, routes: MakeRoutes }),
      modelCatalog: Schema.NonEmptyString,
      carSitemap: CarSitemap,
      landing: LandingPage,
    }),
  }),
);

export function computeSiteCatalogCodeHash(
  entries: readonly string[] = [here("site-catalog.ts"), here("site-catalog-cache.ts")],
): string {
  const seen = new Set<string>();
  const ts = new Bun.Transpiler({ loader: "ts" });
  const queue = entries.map((e) => realpathSync(e));
  const hash = createHash("sha256").update("v1\0");

  for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
    if (seen.has(f)) continue;
    seen.add(f);

    for (const { path: s } of ts.scanImports(readFileSync(f, "utf8"))) {
      if (/^(node|bun|cloudflare):/u.test(s)) continue;
      const t = realpathSync(Bun.resolveSync(s, dirname(f)));

      if (t.startsWith(DIR) && !t.includes("/node_modules/") && /\.[cm]?[jt]sx?$/u.test(t))
        queue.push(t);
    }
  }

  for (const f of [...seen].sort()) hash.update(`${f.slice(DIR.length)}\0`).update(readFileSync(f));

  return hash.digest("hex");
}

export const readSiteCatalogWatermark = Effect.fnUntraced(function* (now: number) {
  const sql = yield* SqlClient.SqlClient;
  const t = Math.trunc(now);

  const [row] = yield* Schema.decodeUnknownEffect(WatermarkRows)(
    yield* sql`WITH yard_pub AS MATERIALIZED (SELECT y.source, y.code, y.updated_at, p.day, p.digest, p.committed_at, NULLIF(ctx.context #>> '{yard,check,at}', '')::bigint AS ctx_check_at FROM inventory.yard y LEFT JOIN inventory.current_yard_context ctx ON (ctx.source, ctx.code) = (y.source, y.code) LEFT JOIN LATERAL (SELECT day, digest, committed_at FROM inventory.crawl_publication WHERE source = y.source AND yard = y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1) p ON true), census_clocks AS (SELECT p.source, p.day, p.digest, coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at) AS published_at FROM (SELECT source, day, digest, max(committed_at) AS committed_at FROM yard_pub WHERE committed_at IS NOT NULL GROUP BY 1,2,3) p LEFT JOIN inventory.source_census c ON (p.source, p.day, p.digest) = (c.source, c.day, c.closure_sha256) AND c.receipt IS NOT NULL),
    states AS (SELECT y.source, y.code, y.day::text AS day, y.digest, y.committed_at, GREATEST(y.committed_at, y.ctx_check_at, NULLIF(y.updated_at, 0)) AS check_at, CASE WHEN y.committed_at IS NOT NULL AND y.updated_at <= y.committed_at THEN coalesce(c.published_at, y.committed_at) WHEN y.updated_at > 0 THEN y.updated_at ELSE coalesce(c.published_at, y.committed_at) END AS confirmed_at FROM yard_pub y LEFT JOIN census_clocks c ON (y.source, y.day, y.digest) = (c.source, c.day, c.digest)), clk AS (SELECT ${t}::bigint AS t, ${new Date(t).toISOString().slice(0, 10)}::text AS day), src_clocks AS (SELECT src, max(at) AS at FROM (SELECT p->>'source' AS src, (p->>'publishedAt')::bigint AS at FROM inventory.search_visibility sv, jsonb_array_elements(sv.publications) p WHERE sv.singleton UNION ALL SELECT source, confirmed_at FROM states, clk WHERE confirmed_at IS NOT NULL AND confirmed_at <= clk.t) u GROUP BY src)
    SELECT md5(jsonb_build_array(clk.day, sv.captured_at, sv.owner_hidden, sv.publications, (SELECT jsonb_agg(row_to_json(y) ORDER BY y.source, y.code) FROM inventory.yard y), (SELECT jsonb_agg(jsonb_build_array(c.source, c.code, c.context #> '{yard,check}') ORDER BY c.source, c.code) FROM inventory.current_yard_context c), (SELECT jsonb_agg(jsonb_build_array(b.source, b.location_code, b.established_at) ORDER BY b.source, b.location_code) FROM inventory.yard_arrival_baseline b), (SELECT row_to_json(cs) FROM inventory.car_sitemap cs WHERE singleton), (SELECT row_to_json(mp) FROM inventory.model_publication mp WHERE singleton), (SELECT jsonb_agg(row_to_json(ds) ORDER BY ds.kind) FROM inventory.directory_sitemap ds),
      (SELECT jsonb_build_array(count(*), max(updated_at)) FROM inventory.vin_decode_cache), (SELECT jsonb_build_array(count(*), max(committed_at)) FROM inventory.crawl_publication WHERE committed_at IS NOT NULL), (SELECT jsonb_build_array(count(*)::int, max(recorded_at)::float8) FROM inventory.vehicle_departure WHERE source = 'yard_os'), (SELECT jsonb_agg(jsonb_build_array(sc.src, sc.at, clk.t - sc.at > 129600000, clk.t - sc.at >= 259200000, clk.t - sc.at >= 1209600000, clk.t - sc.at >= 2592000000, sc.at > clk.t) ORDER BY sc.src) FROM src_clocks sc), (SELECT jsonb_agg(jsonb_build_array(s.source, s.code, s.day, s.digest, s.committed_at, s.confirmed_at, s.check_at, clk.t - coalesce(s.check_at, sc.at) >= 259200000, clk.t - s.confirmed_at >= 259200000, clk.t - s.confirmed_at >= 1209600000, clk.t - s.confirmed_at >= 2592000000, s.confirmed_at > clk.t, s.committed_at > clk.t) ORDER BY s.source, s.code) FROM states s LEFT JOIN src_clocks sc ON sc.src = s.source))::text) AS watermark FROM inventory.search_visibility sv, clk WHERE sv.singleton`,
  );

  return row?.watermark ?? null;
});

export function r2SiteCatalogStore(
  accountId: string,
  bucket: string,
  timeoutMs = 10_000,
  creds = CredentialsFromEnv,
): SiteCatalogCacheStore {
  let pending: Promise<Bun.S3Client | string> | null = null;

  const call = (key: string, body?: Uint8Array) =>
    Effect.tryPromise({
      try: async () => {
        const s3 = await (pending ??= Effect.runPromise(
          assetPublisherSession(accountId, bucket, "site-catalog-cache").pipe(
            Effect.provide([creds, FetchHttpClient.layer]),
            Effect.timeoutOption(Duration.millis(timeoutMs)),
            Effect.map(Option.getOrElse(() => "session_timeout")),
            Effect.catch(() => Effect.succeed("session_unavailable")),
          ),
        ));

        if (!(s3 instanceof Bun.S3Client)) throw new Error(s3);
        const method = body ? "PUT" : "GET";

        const res = await fetch(s3.presign(key, { method, expiresIn: 60 }), {
          method,
          body: body ? Uint8Array.from(body) : null,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });

        if (!body && res.status === 404) return null;
        else if (!res.ok) throw new Error(`http_${res.status}`);
        else return body ? null : new Uint8Array(await res.arrayBuffer());
      },
      catch: (e) => {
        if (!(e instanceof Error)) return "network_error";
        else if (/^(Timeout|Abort)Error$/u.test(e.name)) return "timeout";
        else return /^(session_\w+|http_\d{3})$/u.test(e.message) ? e.message : e.name;
      },
    });

  return { get: (k) => call(k), put: (k, b) => call(k, b).pipe(Effect.asVoid) };
}

export const readCachedSiteCatalog = Effect.fnUntraced(function* (
  stage: string,
  store: SiteCatalogCacheStore,
  codeHash: string = (codeHashMemo ??= computeSiteCatalogCodeHash()),
) {
  const note = (s: "hit" | "miss" | "stored" | "bypass" | "fallback", d: string) =>
    (s === "fallback" ? Effect.logWarning : Effect.logInfo)(
      `site-catalog-cache status=${s} stage=${stage} ${d}`,
    );

  const now = yield* Clock.currentTimeMillis;
  const mark = () => readSiteCatalogWatermark(now).pipe(Effect.catch(() => Effect.succeed("")));
  const wm = process.env.SITE_CATALOG_CACHE === "bypass" ? "bypass" : yield* mark();
  const why = wm ? "reason=env" : `reason=watermark_${wm === "" ? "error" : "empty"}`;

  if (!wm || wm === "bypass")
    return yield* note(wm ? "bypass" : "fallback", why).pipe(Effect.andThen(readSiteCatalog));

  const key = sha256(JSON.stringify([1, codeHash, wm]));
  const tag = `key=${key.slice(0, 12)}`;
  const obj = `${PAGE_CACHE_PREFIX}site-catalog/${encodeURIComponent(stage)}/${key}.json.gz`;
  const got = yield* Effect.result(store.get(obj));

  if (Result.isFailure(got)) yield* note("fallback", `${tag} op=get reason=${got.failure}`);
  else if (got.success === null) yield* note("miss", tag);
  else {
    try {
      const h = decodeSnapshot(JSON.parse(gunzipSync(got.success).toString("utf8")));

      if (Option.isSome(h) && h.value.key === key)
        return yield* note("hit", `${tag} bytes=${got.success.byteLength}`).pipe(
          Effect.as(h.value.catalog),
        );
    } catch {}

    yield* note("fallback", `${tag} op=get reason=invalid_snapshot`);
  }

  const catalog = yield* readSiteCatalog;

  if ((yield* mark()) !== wm) yield* note("fallback", `${tag} op=put reason=watermark_changed`);
  else {
    const gz = Uint8Array.from(gzipSync(JSON.stringify({ version: 1, key, catalog })));
    const put = yield* Effect.result(store.put(obj, gz));

    if (Result.isSuccess(put)) yield* note("stored", `${tag} bytes=${gz.byteLength}`);
    else yield* note("fallback", `${tag} op=put reason=${put.failure}`);
  }

  return catalog;
});
