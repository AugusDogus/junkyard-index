import { createHash } from "node:crypto";
import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { DAY_MS, DORMANT_YARD_PAGE_DAYS } from "@junkyard-index/inventory/yard-freshness";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { renderYardView, type LocalYardBounty } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Option, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { AcceptedKilleenPublication } from "./infrastructure/killeen-document.ts";
import {
  PublishedSnapshotCache,
  hasDefaultEdgeCache,
  type EdgeCache,
  type SnapshotBucket,
  type SnapshotStore,
} from "./infrastructure/published-snapshot-cache.ts";
import { matchOpenBountiesForYard, readOpenBountyCandidatesOption } from "./bounties/yard-match.ts";
import { readSearchVisibility } from "./search-visibility.ts";
import { acceptedKilleenPublication, killeenPublicationProof } from "./yard/killeen-publication.ts";
import { readBodyTypes } from "./stand-ins.ts";
import { reportFailure } from "./telemetry/sentry.ts";
import { YardReadCache } from "./yard/read-cache.ts";
import { StoredYardContext, YardTaxon } from "./yard/stored-context.ts";

// The SELECT, cache payload and single-pass decoder share this order. Each vehicle crosses Hyperdrive and R2 without repeated keys.
const listingFields = Struct.keys(YardListingRow.fields);

const listingFieldsTag = createHash("sha256")
  .update(listingFields.join(","))
  .digest("hex")
  .slice(0, 8);

const decodeListingRow = Schema.decodeUnknownOption(YardListingRow);

function decodeListingTuples(
  tuples: readonly unknown[],
): Option.Option<readonly (typeof YardListingRow.Type)[]> {
  const out: (typeof YardListingRow.Type)[] = [];

  for (let index = 0; index < tuples.length; index += 1) {
    const row = tuples[index];

    if (!Array.isArray(row) || row.length !== listingFields.length) return Option.none();

    const parsed = decodeListingRow({
      vin: row[0],
      year: row[1],
      make: row[2],
      model: row[3],
      source_model: row[4],
      color: row[5],
      stock_number: row[6],
      image_url: row[7],
      available_date: row[8],
      section: row[9],
      row: row[10],
      space: row[11],
      details_url: row[12],
      engine: row[13],
      trim: row[14],
      first_seen_at: row[15],
      last_seen_at: row[16],
      missing_since_at: row[17],
      observed_arrival_at: row[18],
    });

    if (Option.isNone(parsed)) return Option.none();

    out.push(parsed.value);
  }

  return Option.some(out);
}

const decodeListingTuplesJson = (
  jsonText: string,
): Option.Option<readonly (typeof YardListingRow.Type)[]> => {
  try {
    const parsed: unknown = JSON.parse(jsonText);

    return Array.isArray(parsed) ? decodeListingTuples(parsed) : Option.none();
  } catch {
    return Option.none();
  }
};

const MetaLookup = Schema.Tuple([
  Schema.Struct({
    taxonomyVersion: Schema.NonEmptyString,
    context: Schema.NullOr(StoredYardContext),
    publication: Schema.NullOr(AcceptedKilleenPublication),
    lastPublishedAt: Schema.NullOr(Schema.Finite),
    yardUpdatedAt: Schema.NullOr(Schema.Finite),
    lastDepartedAt: Schema.NullOr(Schema.Finite),
    rowsJson: Schema.NullOr(Schema.String),
  }),
]);

const TaxonomyLookup = Schema.Tuple([
  Schema.Struct({
    taxonomyVersion: Schema.NonEmptyString,
    taxonomy: Schema.Array(YardTaxon),
  }),
]);

const VehicleLookup = Schema.Tuple([Schema.Struct({ rowsJson: Schema.String })]);
const PathRow = Schema.Array(Schema.Struct({ path: Schema.String }));

const yardRowsCache =
  PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);

const defaultYardReadCache = YardReadCache.create();

export function yardSnapshotVersion(meta: {
  readonly lastPublishedAt: number | null;
  readonly yardUpdatedAt: number | null;
  readonly lastDepartedAt: number | null;
  readonly publishedAt: number | null;
  readonly checkedAt: number | null;
  readonly count: number;
}): string | null {
  const publishedAt = Math.max(
    meta.lastPublishedAt ?? 0,
    meta.yardUpdatedAt ?? 0,
    meta.lastDepartedAt ?? 0,
    meta.publishedAt ?? 0,
    meta.checkedAt ?? 0,
  );

  return publishedAt > 0 ? `${publishedAt}-${meta.count}-${listingFieldsTag}` : null;
}

const resolveRenamedYardPath = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  oldYardPath: string,
) {
  const [{ hasRedirectTable }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ hasRedirectTable: Schema.Boolean })]),
  )(
    yield* sql`SELECT to_regclass('inventory.yard_path_redirect') IS NOT NULL AS "hasRedirectTable"`,
  );

  if (hasRedirectTable) {
    const [recorded] = yield* Schema.decodeUnknownEffect(PathRow)(
      yield* sql`SELECT c.path FROM inventory.yard_path_redirect r
        JOIN inventory.current_yard_context c USING (source, code)
        WHERE r.old_path = ${oldYardPath} AND c.path <> ${oldYardPath}
        LIMIT 1`,
    );

    if (recorded) return recorded.path;
  }

  const [fromLegacy] = yield* Schema.decodeUnknownEffect(PathRow)(
    yield* sql`SELECT c.path FROM inventory.yard_page_context o
      JOIN inventory.current_yard_context c USING (source, code)
      WHERE o.path = ${oldYardPath} AND c.path <> ${oldYardPath}
      LIMIT 1`,
  );

  if (fromLegacy) return fromLegacy.path;

  const historicalTarget = YardPathRedirect.target(oldYardPath);

  if (!historicalTarget) return null;

  const [live] = yield* Schema.decodeUnknownEffect(PathRow)(
    yield* sql`SELECT path FROM inventory.current_yard_context
      WHERE path = ${historicalTarget} LIMIT 1`,
  );

  return live ? live.path : null;
});

// Tracks every write to the singleton taxonomy source without detoasting taxonomy JSONB.
const taxonomyVersionSql = (sql: SqlClient.SqlClient) =>
  sql`CASE
    WHEN n.committed_at IS NOT NULL
      THEN 'n:' || n.committed_at::text || ':' || p.context_sha256 || ':' || n.xmin::text || ':' || n.ctid::text
    ELSE 'p:' || p.captured_at::text || ':' || p.context_sha256 || ':' || p.xmin::text || ':' || p.ctid::text
  END`;

const loadYardMeta = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" | "proof",
) {
  const publicationSql = mode === "proof" ? acceptedKilleenPublication(sql) : sql`NULL::jsonb`;
  const columns = sql.csv(listingFields.map((field) => sql`${sql(field)}`));

  const rowsSql =
    mode === "proof"
      ? sql`coalesce((SELECT json_agg(json_build_array(${columns})) FROM inventory.vehicle v
          WHERE v.source=c.source AND v.location_code=c.code AND v.missing_since_at IS NULL),'[]'::json)::text`
      : sql`NULL::text`;

  const [row] = yield* Schema.decodeUnknownEffect(MetaLookup)(
    yield* sql`SELECT ${taxonomyVersionSql(sql)} AS "taxonomyVersion", c.context, ${publicationSql} AS publication,
      (SELECT max(cp.committed_at)::float8 FROM inventory.crawl_publication cp
        WHERE cp.source=c.source AND cp.yard=c.code AND cp.committed_at IS NOT NULL) AS "lastPublishedAt",
      (SELECT NULLIF(y.updated_at, 0)::float8 FROM inventory.yard y
        WHERE y.source=c.source AND y.code=c.code) AS "yardUpdatedAt",
      (SELECT max(d.departed_at)::float8 FROM inventory.vehicle_departure d
        WHERE d.source=c.source AND d.location_code=c.code) AS "lastDepartedAt",
      ${rowsSql} AS "rowsJson"
      FROM inventory.yard_page_publication p
      LEFT JOIN inventory.native_yard_directory n USING (singleton)
      LEFT JOIN inventory.current_yard_context c ON c.path=${route.yard}`,
  );

  return row;
});

const loadYardTaxonomy = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  expectedVersion: string,
  readCache: YardReadCache | null,
) {
  const cached = readCache?.getTaxonomy(expectedVersion);

  if (cached !== undefined) return cached;

  const [row] = yield* Schema.decodeUnknownEffect(TaxonomyLookup)(
    yield* sql`SELECT ${taxonomyVersionSql(sql)} AS "taxonomyVersion",
      coalesce(n.taxonomy, p.taxonomy) AS taxonomy
      FROM inventory.yard_page_publication p
      LEFT JOIN inventory.native_yard_directory n USING (singleton)`,
  );

  if (readCache !== null) {
    readCache.setTaxonomy(row.taxonomyVersion, row.taxonomy);
  }

  return row.taxonomy;
});

const loadCachedSearchVisibility = Effect.fnUntraced(function* (
  now: number,
  source: string,
  code: string,
  latestYardTouch: number,
  readCache: YardReadCache | null,
) {
  const cached = readCache?.getVisibility(now);

  if (
    cached !== undefined &&
    (!cached.value.isYardHidden(source, code) || latestYardTouch <= cached.fetchedAt)
  ) {
    return Option.some(cached.value);
  }

  const fresh = yield* readSearchVisibility(now).pipe(Effect.option);

  if (Option.isSome(fresh) && readCache !== null) {
    readCache.setVisibility(now, fresh.value);
  }

  return fresh;
});

const loadCachedOpenBounties = Effect.fnUntraced(function* (
  now: number,
  readCache: YardReadCache | null,
) {
  const cached = readCache?.getBounties(now);

  if (cached !== undefined) return Option.some(cached);

  const fresh = yield* readOpenBountyCandidatesOption;

  if (Option.isSome(fresh) && readCache !== null) {
    readCache.setBounties(now, fresh.value);
  }

  return fresh;
});

const decodeTuplesJsonOrFail = (jsonText: string) => {
  const decoded = decodeListingTuplesJson(jsonText);

  return Option.isSome(decoded)
    ? Effect.succeed(decoded.value)
    : Schema.decodeUnknownEffect(Schema.Array(YardListingRow))(jsonText);
};

const loadYardVehicles = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: string,
  code: string,
) {
  const columns = sql.csv(listingFields.map((field) => sql`${sql(field)}`));

  const [row] = yield* Schema.decodeUnknownEffect(VehicleLookup)(
    yield* sql`SELECT coalesce((SELECT json_agg(json_build_array(${columns})) FROM inventory.vehicle v
      WHERE v.source=${source} AND v.location_code=${code} AND v.missing_since_at IS NULL),'[]'::json)::text AS "rowsJson"`,
  );

  const value = yield* decodeTuplesJsonOrFail(row.rowsJson);

  return { value, json: row.rowsJson };
});

function withConfirmedTimestamps(
  context: typeof StoredYardContext.Type,
  mode: "canonical" | "redirect-metadata" | "proof",
  lastPublishedAt: number | null,
  yardUpdatedAt: number | null,
) {
  const latest =
    lastPublishedAt !== null || yardUpdatedAt !== null
      ? Math.max(lastPublishedAt ?? 0, yardUpdatedAt ?? 0)
      : null;

  if (
    mode === "proof" ||
    latest === null ||
    latest <= 0 ||
    (!context.checkUnknown && context.checkedAt !== null && latest <= context.checkedAt)
  )
    return context;

  return {
    ...context,
    checkedAt: Math.max(context.checkedAt ?? 0, latest),
    checkUnknown: false,
    yard: {
      ...context.yard,
      check: {
        at: Math.max(context.yard.check?.at ?? 0, latest),
        lastArrivalAt: context.yard.check?.lastArrivalAt ?? null,
      },
    },
  };
}

export const readYardPage = Effect.fnUntraced(function* (
  path: string,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" | "proof" = "canonical",
  options?: {
    readonly snapshotBucket?: SnapshotBucket | null;
    readonly edgeCache?: EdgeCache | null;
    readonly store?: SnapshotStore<readonly (typeof YardListingRow.Type)[]>;
    readonly readCache?: YardReadCache;
  },
) {
  const sql = yield* SqlClient.SqlClient;

  const hasEdgeCache =
    options?.edgeCache !== undefined ? options.edgeCache !== null : hasDefaultEdgeCache();

  const readCache =
    options?.readCache ??
    (options?.store === undefined && (options?.snapshotBucket != null || hasEdgeCache)
      ? defaultYardReadCache
      : null);

  let activeRoute = route;
  let meta = yield* loadYardMeta(sql, activeRoute, mode);

  if (!meta.context) {
    if (mode === "proof") return HttpServerResponse.empty({ status: 404 });

    const targetYard = yield* resolveRenamedYardPath(sql, route.yard);

    if (!targetYard) return HttpServerResponse.empty({ status: 404 });

    activeRoute = YardPathRedirect.rewrite(route, targetYard);

    if (mode !== "redirect-metadata") {
      const taxonomy = yield* loadYardTaxonomy(sql, meta.taxonomyVersion, readCache);
      const redirected = YardDetailRoute.resolve(activeRoute, taxonomy);

      if (!redirected) return HttpServerResponse.empty({ status: 404 });

      return HttpServerResponse.empty({
        status: 308,
        headers: { location: redirected.canonical },
      });
    }

    meta = yield* loadYardMeta(sql, activeRoute, mode);

    if (!meta.context) return HttpServerResponse.empty({ status: 404 });
  }

  const now = yield* Clock.currentTimeMillis;

  let visibility =
    mode !== "proof"
      ? yield* loadCachedSearchVisibility(
          now,
          meta.context.yard.source,
          meta.context.yard.code,
          Math.max(meta.lastPublishedAt ?? 0, meta.yardUpdatedAt ?? 0),
          readCache,
        )
      : Option.none();

  let effectiveContext: typeof StoredYardContext.Type | null = null;
  let effectiveTaxonomy: readonly (typeof YardTaxon.Type)[] | null = null;
  let rows: readonly (typeof YardListingRow.Type)[] = [];
  let resolved: NonNullable<ReturnType<typeof YardDetailRoute.resolve>> | null = null;
  let redirecting = false;

  // Retry once on count mismatch in case a publish landed between loadYardMeta and loadYardVehicles.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      meta = yield* loadYardMeta(sql, activeRoute, mode);

      if (mode !== "proof" && meta.context) {
        visibility = yield* loadCachedSearchVisibility(
          now,
          meta.context.yard.source,
          meta.context.yard.code,
          Math.max(meta.lastPublishedAt ?? 0, meta.yardUpdatedAt ?? 0),
          readCache,
        );
      }
    }

    if (!meta.context) return HttpServerResponse.empty({ status: 404 });

    const { context, taxonomyVersion, lastPublishedAt, yardUpdatedAt, lastDepartedAt } = meta;

    let candidate = withConfirmedTimestamps(context, mode, lastPublishedAt, yardUpdatedAt);
    let visibilityHidden: boolean | null = null;

    if (Option.isSome(visibility)) {
      visibilityHidden = visibility.value.isYardHidden(candidate.yard.source, candidate.yard.code);

      if (visibilityHidden) {
        const sinceAt =
          candidate.checkedAt ?? candidate.yard.check?.at ?? candidate.yard.publishedAt;

        if (sinceAt === null || now - sinceAt > DORMANT_YARD_PAGE_DAYS * DAY_MS)
          return HttpServerResponse.empty({ status: 404 });

        candidate = {
          ...candidate,
          yard: {
            ...candidate.yard,
            count: 0,
            dormant: { kind: "unconfirmed", since: new Date(sinceAt).toISOString() },
          },
        };
      }
    }

    const taxonomy = yield* loadYardTaxonomy(sql, taxonomyVersion, readCache);
    const nextResolved = YardDetailRoute.resolve(activeRoute, taxonomy);

    if (!nextResolved) return HttpServerResponse.empty({ status: 404 });

    redirecting = path !== nextResolved.canonical;

    if (redirecting && mode !== "redirect-metadata")
      return HttpServerResponse.empty({
        status: 308,
        headers: { location: nextResolved.canonical },
      });

    if (meta.rowsJson !== null) {
      rows = yield* decodeTuplesJsonOrFail(meta.rowsJson);
    } else {
      const version = yardSnapshotVersion({
        lastPublishedAt,
        yardUpdatedAt,
        lastDepartedAt,
        publishedAt: context.yard.publishedAt,
        checkedAt: context.checkedAt,
        count: context.yard.count,
      });

      const loadVehicles = loadYardVehicles(sql, context.yard.source, context.yard.code);

      const store = options?.store ?? yardRowsCache;

      rows =
        version === null
          ? (yield* loadVehicles).value
          : yield* store.readOrPopulate({
              key: {
                namespace: "yards",
                entity: `${context.yard.source}/${context.yard.code}`,
                version,
              },
              decode: decodeListingTuplesJson,
              load: loadVehicles,
              shouldStore: (loaded) =>
                context.yard.dormant !== null || loaded.length === context.yard.count,
              bucket: options?.snapshotBucket ?? null,
              ...(options?.edgeCache !== undefined ? { edgeCache: options.edgeCache } : undefined),
            });
    }

    if (
      visibilityHidden === false &&
      candidate.yard.dormant?.kind === "unconfirmed" &&
      rows.length > 0
    ) {
      candidate = { ...candidate, yard: { ...candidate.yard, count: rows.length, dormant: null } };
    }

    effectiveContext = candidate;
    effectiveTaxonomy = taxonomy;
    resolved = nextResolved;

    if (mode === "proof" || candidate.yard.dormant || rows.length === candidate.yard.count) break;
  }

  if (
    !effectiveContext ||
    !effectiveTaxonomy ||
    !resolved ||
    (!effectiveContext.yard.dormant && rows.length !== effectiveContext.yard.count)
  )
    return HttpServerResponse.empty({ status: 503 });

  const model = YardPage.document(
    effectiveContext,
    activeRoute,
    effectiveTaxonomy,
    rows,
    now,
    "https://junkyardindex.com",
  );

  if (redirecting) {
    // A known alias still redirects when its canonical page has no inventory.
    // The incumbent uses the site-wide head for that redirect.
    const metadata = model
      ? {
          title: model.title,
          description: model.description,
          canonical: model.canonical,
          noIndexFollow: model.noIndexFollow,
        }
      : null;

    return yield* HttpServerResponse.json(metadata, {
      status: 308,
      headers: { location: resolved.canonical, "cache-control": "private, no-store" },
    });
  }

  if (!model) return HttpServerResponse.empty({ status: 404 });

  const proof = meta.publication
    ? killeenPublicationProof(model, rows, meta.publication, now)
    : null;

  if (mode === "proof" && proof === null) return HttpServerResponse.empty({ status: 503 });

  let localBounties: readonly LocalYardBounty[] = [];

  if (mode !== "proof" && !effectiveContext.yard.dormant) {
    const candidates = yield* loadCachedOpenBounties(now, readCache);

    if (Option.isSome(candidates)) {
      localBounties = matchOpenBountiesForYard(
        { lat: effectiveContext.yard.lat, lng: effectiveContext.yard.lng },
        rows,
        candidates.value,
      );
    }
  }

  // A failed read costs the drawings, never the yard page.
  const bodyTypes = yield* readBodyTypes(
    model.page.vehicles,
    readCache ? { cache: readCache.bodyClasses, now } : undefined,
  ).pipe(
    Effect.tapCause(reportFailure("api.read")),
    Effect.orElseSucceed(() => new Map()),
  );

  const { html, drawings } = yield* Effect.try(() =>
    renderYardView(model, localBounties, bodyTypes),
  );

  const document = {
    title: model.title,
    description: model.description,
    canonical: model.canonical,
    noIndexFollow: model.noIndexFollow,
    html,
    ...(drawings ? { drawings } : undefined),
  };

  return yield* HttpServerResponse.json(proof ? { ...document, proof } : document, {
    headers: { "cache-control": "private, no-store" },
  });
});
