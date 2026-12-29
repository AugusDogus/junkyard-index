import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { DAY_MS, YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CensusIdentity, CensusPlan, type CensusKeptYard, type CensusSource } from "./contracts.ts";
import { conflict, hasIndependentYards } from "./source-policy.ts";

const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const rows = Schema.Array(Schema.Struct({ code: Schema.NonEmptyString, accepted: count }));

const yardHistoryRows = Schema.Array(
  Schema.Struct({
    code: Schema.NonEmptyString,
    accepted: count,
    publishedAt: Schema.NullOr(count),
  }),
);

const base = Schema.Struct({
  source: CensusIdentity.fields.source,
  runId: Schema.NonEmptyString,
  publishedAt: count,
  accepted: count,
  sha256: CensusIdentity.fields.closureSha256,
  yards: rows,
});

export const seedSourceCensusBaseline = Effect.fnUntraced(function* (input: typeof base.Type) {
  const v = yield* Schema.decodeUnknownEffect(base)(input, { onExcessProperty: "error" });
  const sql = yield* SqlClient.SqlClient;

  if (
    !v.accepted ||
    !v.yards.length ||
    new Set(v.yards.map((y) => y.code)).size !== v.yards.length ||
    v.yards.reduce((sum, y) => sum + y.accepted, 0) !== v.accepted
  )
    return yield* conflict(
      "The historical source total differs from its unique per-yard accepted counts.",
    );
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext(${v.source}))`;

      const started = yield* sql`SELECT 1 FROM inventory.source_census WHERE source=${v.source}
    AND NOT EXISTS(SELECT 1 FROM inventory.source_census_baseline WHERE source=${v.source}) LIMIT 1`;

      if (started.length)
        return yield* conflict(
          "A candidate run already exists without its expected source bootstrap.",
        );

      const stored =
        yield* sql`INSERT INTO inventory.source_census_baseline AS b(source,source_run_id,published_at,accepted,sha256,yard_counts)
    VALUES(${v.source},${v.runId},${v.publishedAt},${v.accepted},${v.sha256},${JSON.stringify([...v.yards].sort((a, b) => a.code.localeCompare(b.code)))}::jsonb)
    ON CONFLICT(source) DO UPDATE SET source=b.source WHERE (b.source_run_id,b.published_at,b.accepted,b.sha256,b.yard_counts)=
    (excluded.source_run_id,excluded.published_at,excluded.accepted,excluded.sha256,excluded.yard_counts) RETURNING 1`;

      if (!stored.length)
        return yield* conflict("A different source census bootstrap already owns this source.");
    }),
  );
});

export const previousSourceCensus = Effect.fnUntraced(function* (source: typeof CensusSource.Type) {
  const sql = yield* SqlClient.SqlClient;

  const r = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        accepted: count,
        publishedAt: count,
        runId: Schema.NonEmptyString,
        digest: CensusIdentity.fields.closureSha256,
      }),
    ),
  )(
    yield* sql`SELECT * FROM (SELECT (receipt->>'accepted')::integer AS accepted,coalesce(plan#>>'{ordinaryClock,publishedAt}',receipt->>'committedAt')::float8 AS "publishedAt",
      run_id AS "runId",closure_sha256 AS digest FROM inventory.source_census WHERE source=${source} AND receipt IS NOT NULL
      UNION ALL SELECT accepted,published_at::float8,source_run_id,sha256 FROM inventory.source_census_baseline WHERE source=${source}) q
      ORDER BY "publishedAt" DESC, "runId" DESC LIMIT 1`,
  );

  const [prior] = r;

  if (!prior)
    return yield* conflict(
      "Import the verified source-run receipt and per-yard baseline before publishing.",
    );

  return prior;
});

/** Latest accepted vehicle count and publish timestamp per yard for `source`, across
 * prior committed publications (falling back to bootstrap counts with null `publishedAt`). */
export const previousSourceYardCounts = Effect.fnUntraced(function* (
  source: typeof CensusSource.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* previousSourceCensus(source);

  return yield* Schema.decodeUnknownEffect(yardHistoryRows)(
    yield* sql`SELECT DISTINCT ON (code) code, accepted, published_at AS "publishedAt" FROM (
      SELECT y.code, y.accepted, y.day,
        coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::float8, (c.receipt->>'committedAt')::float8) AS published_at
      FROM inventory.source_census_published_yard y
      JOIN inventory.source_census c
        ON (c.source, c.day, c.run_id) = (y.source, y.day, y.run_id)
      WHERE y.source=${source} AND y.disposition='accepted' AND c.receipt IS NOT NULL
      UNION ALL
      SELECT j.code, j.accepted, '-infinity'::date AS day, NULL::float8 AS published_at
      FROM inventory.source_census_baseline b
      CROSS JOIN jsonb_to_recordset(b.yard_counts) AS j(code text, accepted integer)
      WHERE b.source=${source}
    ) r ORDER BY code, day DESC, published_at DESC NULLS LAST`,
  );
});

export const scopedSourcePrior = Effect.fnUntraced(function* (
  source: typeof CensusSource.Type,
  yards: CensusPlan["yards"],
) {
  const previous = yield* previousSourceCensus(source);

  if (!hasIndependentYards(source)) return previous.accepted;
  const sql = yield* SqlClient.SqlClient;
  const codes = yards.filter((y) => y.disposition === "accepted").map((y) => y.code);

  const [t] = yield* sql<{
    n: number;
  }>`SELECT count(*)::integer AS n FROM inventory.vehicle WHERE source=${source}
    AND missing_since_at IS NULL AND location_code IN (SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb))`;

  if (!t) return yield* conflict("Unable to read publishing yards for the scoped drift baseline.");

  return t.n;
});

/** Latest accepted publication timestamp for `source`, scoped to accepted yards
 * for `hasIndependentYards` sources so concurrent URG tenants do not conflict. */
export const scopedSourcePreviousPublishedAt = Effect.fnUntraced(function* (
  source: typeof CensusSource.Type,
  yards: CensusPlan["yards"],
) {
  if (!hasIndependentYards(source)) return (yield* previousSourceCensus(source)).publishedAt;

  const codes = yards.filter((y) => y.disposition === "accepted").map((y) => y.code);

  if (codes.length === 0) return 0;

  const sql = yield* SqlClient.SqlClient;
  const codesJson = JSON.stringify(codes);

  const [row] = yield* sql<{
    published_at: number | null;
  }>`SELECT max(p.published_at)::float8 AS published_at FROM (
      SELECT coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::float8, (c.receipt->>'committedAt')::float8, 0) AS published_at
      FROM inventory.source_census_published_yard y
      JOIN inventory.source_census c ON (c.source, c.day, c.run_id) = (y.source, y.day, y.run_id)
      WHERE y.source=${source} AND y.disposition='accepted' AND c.receipt IS NOT NULL
        AND y.code IN (SELECT jsonb_array_elements_text(${codesJson}::jsonb))
      UNION ALL
      SELECT b.published_at::float8 AS published_at FROM inventory.source_census_baseline b
      CROSS JOIN jsonb_to_recordset(b.yard_counts) AS j(code text, accepted integer)
      WHERE b.source=${source} AND j.code IN (SELECT jsonb_array_elements_text(${codesJson}::jsonb))
    ) p`;

  return row?.published_at ?? 0;
});

export const readSourceCensusPlan = Effect.fnUntraced(function* (id: CensusIdentity) {
  const sql = yield* SqlClient.SqlClient;

  const [v] = yield* sql<{ plan: unknown }>`SELECT plan FROM inventory.source_census
    WHERE source=${id.source} AND day=${id.day}::date AND run_id=${id.runId} AND closure_sha256=${id.closureSha256}`;

  return v ? yield* Schema.decodeUnknownEffect(CensusPlan)(v.plan) : null;
});

/** Current live (`missing_since_at IS NULL`) vehicle count per yard for `source`. */
export const liveSourceYardCounts = Effect.fnUntraced(function* (
  source: typeof CensusSource.Type,
  codes: readonly string[],
) {
  if (codes.length === 0) return new Map<string, number>();

  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{ code: string; live: number }>`
    SELECT location_code AS code, count(*)::integer AS live FROM inventory.vehicle
    WHERE source = ${source} AND missing_since_at IS NULL
      AND location_code IN (SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb))
    GROUP BY location_code`;

  return new Map(rows.map((row) => [row.code, row.live]));
});

/** Resolves requested kept VINs that are live in that yard, unobserved in this run,
 * and inside the yard's age limit (14d self-service / 30d full-service). */
export const eligibleKeptVinsByYard = Effect.fnUntraced(function* (
  source: typeof CensusSource.Type,
  keptYards: readonly CensusKeptYard[],
  nowMs: number,
  excludeVins: ReadonlySet<string>,
) {
  const keyOf = (vin: string) =>
    VehicleKey.isSynthetic(vin) ? (VehicleKey.withGeneration(vin, 1) ?? vin) : vin;

  const excluded = new Set([...excludeVins].map(keyOf));

  const requests = keptYards.flatMap((yard) => {
    const cutoff =
      Math.trunc(nowMs) - YardFreshness.hideAfterDaysForYard(source, yard.code) * DAY_MS;

    return yard.vehicles
      .filter((v) => !excluded.has(keyOf(v.vin)))
      .map((v) => ({ code: yard.code, vin: v.vin, cutoff }));
  });

  const byYard = new Map<string, Set<string>>();

  if (requests.length === 0) return byYard;

  const sql = yield* SqlClient.SqlClient;

  const matched = yield* sql<{ code: string; vin: string }>`
    SELECT r.code, v.vin
    FROM jsonb_to_recordset(${JSON.stringify(requests)}::jsonb) AS r(code text, vin text, cutoff bigint)
    JOIN inventory.vehicle v ON v.vin = r.vin AND v.source = ${source}
      AND v.location_code = r.code AND v.missing_since_at IS NULL
    JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
    WHERE ${effectiveLastSeenAtSql(sql, "v", "y")} > r.cutoff`;

  for (const { code, vin } of matched) {
    const set = byYard.get(code) ?? new Set<string>();
    set.add(vin);
    byYard.set(code, set);
  }

  return byYard;
});
