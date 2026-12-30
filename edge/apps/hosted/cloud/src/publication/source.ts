import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  eligibleKeptVinsByYard,
  scopedSourcePreviousPublishedAt,
  scopedSourcePrior,
} from "./baseline.ts";
import { CensusIdentity } from "./contracts.ts";
import {
  conflict,
  hasIndependentYards,
  KEPT_VEHICLE_LIMIT_PERCENT,
  sourceQuality,
  urgiisYardQuality,
} from "./source-policy.ts";
import { lockSourceCensus } from "./stage.ts";
import { withSaveTiming } from "./save-timing.ts";
import { publishYardDirectory } from "./directory.ts";
import { reconcileCensusYards } from "./yard-pages.ts";

export {
  censusPartDigest,
  openSourceCensus,
  refreshOpenSourceCensusPriorAccepted,
  stageSourceCensusPart,
} from "./stage.ts";

export {
  previousSourceCensus,
  previousSourceYardCounts,
  scopedSourcePreviousPublishedAt,
  scopedSourcePrior,
  readSourceCensusPlan,
  seedSourceCensusBaseline,
} from "./baseline.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const CensusReceipt = Schema.Struct({
  ...CensusIdentity.fields,
  accepted: natural,
  observed: natural,
  yards: natural,
  committedAt: natural,
});

export interface PublishSourceCensusOptions {
  /**
   * Transaction-local PostgreSQL `lock_timeout` (ms) applied only while acquiring
   * the publish advisory and table locks, then restored before the publish body
   * runs so long commits (such as `hollanderstores`) are never cut short while
   * waiting overlapping ticks fail fast with SQLSTATE `55P03` and defer cleanly.
   */
  readonly lockTimeoutMs?: number | undefined;
  /**
   * When true for an independent-yard source (e.g. tenant-scoped autonomous URG
   * runs), check whether a later day already owns any of this run's accepted
   * yards rather than rejecting because a sibling tenant published a later day.
   */
  readonly scopeLaterDayToAcceptedYards?: boolean | undefined;
}

const saveSourceCensus = Effect.fnUntraced(function* (
  identity: CensusIdentity,
  options?: PublishSourceCensusOptions,
) {
  const sql = yield* SqlClient.SqlClient;

  const lockTimeoutMs =
    options?.lockTimeoutMs !== undefined
      ? Math.max(1, Math.floor(options.lockTimeoutMs))
      : undefined;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      let previousLockTimeout: string | undefined;

      if (lockTimeoutMs !== undefined) {
        // Use transaction-local set_config(..., true) so the setting is safe under
        // Cloudflare Hyperdrive transaction pooling and reverts automatically on
        // COMMIT or ROLLBACK.
        const [current] = yield* sql<{
          readonly value: string;
        }>`SELECT current_setting('lock_timeout') AS value`;

        previousLockTimeout = current?.value;
        yield* sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
      }

      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext(${identity.source}))`;
      const { plan, receipt: existing } = yield* lockSourceCensus(identity);

      if (existing !== null) {
        if (lockTimeoutMs !== undefined) {
          yield* sql`SELECT set_config('lock_timeout', ${previousLockTimeout ?? "0"}, true)`;
        }

        return yield* Schema.decodeUnknownEffect(CensusReceipt)(existing);
      }

      const { source, day, runId } = identity;
      // Match the existing publisher's lock order before resolving owners.
      yield* sql`LOCK TABLE inventory.publication_bootstrap,inventory.crawl_publication,inventory.accepted_census_baseline,
      inventory.vehicle_departure,inventory.yard_arrival_baseline,inventory.vin_decode_cache,inventory.yard,
      inventory.vehicle,search.vehicle IN SHARE ROW EXCLUSIVE MODE`;

      // Restore lock_timeout immediately after acquiring the publish locks so the
      // transaction body itself is never bounded by the lock-wait timeout.
      if (lockTimeoutMs !== undefined) {
        yield* sql`SELECT set_config('lock_timeout', ${previousLockTimeout ?? "0"}, true)`;
      }

      const previousPublishedAt = yield* scopedSourcePreviousPublishedAt(source, plan.yards);
      const prior = yield* scopedSourcePrior(source, plan.yards);
      const key = sql`(source,day,run_id)=(${source},${day}::date,${runId})`;

      const [time] = yield* sql<{
        ms: number;
      }>`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS ms`;

      const clock = plan.ordinaryClock;

      if (
        !time ||
        time.ms < plan.startedAt ||
        (clock !== undefined &&
          (clock.commitStartedAt < plan.startedAt ||
            clock.publishedAt < clock.commitStartedAt ||
            clock.publishedAt > time.ms)) ||
        previousPublishedAt >= plan.startedAt ||
        prior !== plan.priorAccepted ||
        new Date(plan.startedAt).toISOString().slice(0, 10) !== day
      )
        return yield* conflict(
          "The source run dates or its publication baseline changed. Reconcile the sealed run.",
        );

      const acceptedLaterCodes = plan.yards
        .filter((y) => y.disposition === "accepted")
        .map((y) => y.code);

      const later =
        options?.scopeLaterDayToAcceptedYards && hasIndependentYards(source)
          ? yield* sql`SELECT 1 FROM inventory.source_census_published_yard py
              JOIN inventory.source_census c
                ON (c.source, c.day, c.run_id) = (py.source, py.day, py.run_id)
              WHERE py.source=${source}
                AND py.day>${day}::date
                AND py.disposition='accepted'
                AND c.receipt IS NOT NULL
                AND py.code IN (SELECT jsonb_array_elements_text(${JSON.stringify(acceptedLaterCodes)}::jsonb))
              LIMIT 1`
          : yield* sql`SELECT 1 FROM inventory.source_census WHERE source=${source} AND day>${day}::date AND receipt IS NOT NULL LIMIT 1`;

      if (later.length)
        return yield* conflict("Another accepted source publication already owns a later day.");

      const claims = yield* sql<{
        n: number;
        raw: number;
        processed: number;
        reported_duplicates: number;
        rejected: number;
      }>`SELECT
      count(*)::integer AS n,coalesce(sum(raw),0)::integer AS raw,coalesce(sum(processed),0)::integer AS processed,
      coalesce(sum(reported_duplicates),0)::integer AS reported_duplicates,coalesce(sum(rejected),0)::integer AS rejected FROM inventory.source_census_part WHERE ${key}`;

      const [counts] = claims;

      const [actual] = yield* sql<{
        n: number;
        latest: number | null;
      }>`SELECT count(*)::integer AS n,max(arrival_ms)::float8 AS latest FROM inventory.source_census_vehicle WHERE ${key}`;

      if (
        !counts ||
        !actual ||
        counts.n !== plan.parts.length ||
        counts.raw !== plan.expected.raw ||
        counts.processed !== plan.expected.processed ||
        counts.rejected !== plan.expected.rejected ||
        counts.reported_duplicates !== (plan.expected.reportedDuplicates ?? 0) ||
        actual.n !== plan.expected.unique
      )
        return yield* conflict(
          "The staged source parts, accounting or distinct VINs differ from the sealed census.",
        );
      const claimAt = clock?.commitStartedAt ?? time.ms;
      let keptVinsByYard = new Map<string, Set<string>>();
      let keptTotal = 0;

      const acceptedCodes = new Set(
        plan.yards.filter((y) => y.disposition === "accepted").map((y) => y.code),
      );

      const activeKeptYards = (plan.keptYards ?? []).filter((y) => acceptedCodes.has(y.code));

      if (activeKeptYards.length > 0) {
        const [observedRows, stagedCounts] = yield* Effect.all(
          [
            sql<{ vin: string }>`SELECT vin FROM inventory.source_census_observation WHERE ${key}`,
            sql<{ code: string; accepted: number }>`
              SELECT code, count(*)::integer AS accepted FROM inventory.source_census_vehicle
              WHERE ${key} AND code IN (SELECT jsonb_array_elements_text(${JSON.stringify(activeKeptYards.map((y) => y.code))}::jsonb))
              GROUP BY code`,
          ],
          { concurrency: "unbounded" },
        );

        keptVinsByYard = yield* eligibleKeptVinsByYard(
          source,
          activeKeptYards,
          claimAt,
          new Set(observedRows.map((row) => row.vin)),
        );

        const acceptedByCode = new Map(stagedCounts.map((row) => [row.code, row.accepted]));

        for (const [code, vins] of keptVinsByYard) {
          const total = (acceptedByCode.get(code) ?? 0) + vins.size;

          if (vins.size > 0 && vins.size * 100 > total * KEPT_VEHICLE_LIMIT_PERCENT)
            return yield* conflict(
              `Accepted yard ${code} exceeds the ${KEPT_VEHICLE_LIMIT_PERCENT}% kept vehicle limit (${vins.size}/${total} kept). Hold that yard instead of publishing.`,
            );

          keptTotal += vins.size;
        }
      }

      const quality = sourceQuality(plan, actual.latest, keptTotal);

      if (quality) return yield* conflict(quality);

      const confirmedDropYards = new Set(plan.confirmedDropYards ?? []);

      // Hard invariant: never accept a yard with 0 staged vehicles AND 0 staged
      // observations when it had prior cars (last accepted count > 0 or live
      // vehicles > 0), unless explicitly confirmed on a second separate UTC day.
      const emptyAccepted = yield* sql<{
        code: string;
        prior_accepted: number;
        live_vehicles: number;
      }>`SELECT y.code,
        coalesce((
          SELECT p.accepted FROM (
            SELECT py.accepted, py.day,
              coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::float8, (c.receipt->>'committedAt')::float8, 0) AS published_at
            FROM inventory.source_census_published_yard py
            JOIN inventory.source_census c
              ON (c.source, c.day, c.run_id) = (py.source, py.day, py.run_id)
            WHERE py.source=${source} AND py.code=y.code AND py.disposition='accepted' AND c.receipt IS NOT NULL
            UNION ALL
            SELECT j.accepted, '-infinity'::date AS day, b.published_at::float8 AS published_at
            FROM inventory.source_census_baseline b
            CROSS JOIN jsonb_to_recordset(b.yard_counts) AS j(code text, accepted integer)
            WHERE b.source=${source} AND j.code=y.code
          ) p
          ORDER BY p.day DESC, p.published_at DESC
          LIMIT 1
        ), 0)::integer AS prior_accepted,
        (SELECT count(*)::integer FROM inventory.vehicle v
          WHERE v.source=${source} AND v.location_code=y.code AND v.missing_since_at IS NULL) AS live_vehicles
      FROM jsonb_to_recordset(${JSON.stringify(plan.yards)}::jsonb) AS y(code text,disposition text)
      WHERE y.disposition='accepted'
        AND NOT EXISTS (
          SELECT 1 FROM inventory.source_census_vehicle s
          WHERE (s.source,s.day,s.run_id)=(${source},${day}::date,${runId}) AND s.code=y.code
        )
        AND NOT EXISTS (
          SELECT 1 FROM inventory.source_census_observation o
          WHERE (o.source,o.day,o.run_id)=(${source},${day}::date,${runId}) AND o.code=y.code
        )`;

      const unconfirmedEmpty = emptyAccepted.find(
        (row) =>
          (row.prior_accepted > 0 || row.live_vehicles > 0) && !confirmedDropYards.has(row.code),
      );

      if (unconfirmedEmpty)
        return yield* conflict(
          `Accepted yard ${unconfirmedEmpty.code} has 0 staged vehicles and 0 staged observations despite prior inventory (last accepted: ${unconfirmedEmpty.prior_accepted}, live: ${unconfirmedEmpty.live_vehicles}). Mark it preserved or confirm the drop on subsequent UTC days before publishing.`,
        );

      if (source === "urgiis" && plan.engineValidated !== true) {
        const yards = yield* sql<{ code: string; accepted: number; prior: number }>`SELECT y.code,
        (SELECT count(*)::integer FROM inventory.source_census_vehicle s
          WHERE (s.source,s.day,s.run_id)=(${source},${day}::date,${runId}) AND s.code=y.code) AS accepted,
        (SELECT count(*)::integer FROM inventory.vehicle v
          WHERE v.source=${source} AND v.location_code=y.code AND v.missing_since_at IS NULL) AS prior
        FROM jsonb_to_recordset(${JSON.stringify(plan.yards)}::jsonb) AS y(code text,disposition text)
        WHERE y.disposition='accepted'`;

        const yardQuality = urgiisYardQuality(
          yards
            .filter((y) => !confirmedDropYards.has(y.code))
            .map((y) => ({
              ...y,
              kept: keptVinsByYard.get(y.code)?.size ?? 0,
            })),
        );

        if (yardQuality) return yield* conflict(yardQuality);
      }

      const roster = sql`jsonb_to_recordset(${JSON.stringify(plan.yards)}::jsonb) AS y(code text,disposition text)`;

      if (new Set(plan.yards.map((y) => y.code)).size !== plan.yards.length)
        return yield* conflict("The source closure repeats a publishing yard.");

      const missing = yield* sql`SELECT code FROM (
      SELECT code FROM inventory.yard WHERE source=${source}
      UNION SELECT code FROM inventory.source_census_published_yard WHERE source=${source}
      UNION SELECT y->>'code' FROM inventory.source_census_baseline b,
        LATERAL jsonb_array_elements(b.yard_counts) y WHERE b.source=${source}
      ) known WHERE code NOT IN(SELECT y.code FROM ${roster}) LIMIT 1`;

      if (missing.length)
        return yield* conflict("An existing source yard has no accepted or preserved disposition.");

      // A preserved yard keeps even a VIN claimed by an admitted sibling until its
      // own native handoff resolves the new owner. Reject the conflicting closure.
      const move =
        yield* sql`SELECT 1 FROM inventory.source_census_observation s JOIN inventory.vehicle v ON v.vin=s.vin
      WHERE (s.source,s.day,s.run_id)=(${source},${day}::date,${runId}) AND v.source=${source}
      AND v.location_code IN(SELECT y.code FROM ${roster} WHERE y.disposition='preserved') LIMIT 1`;

      if (move.length)
        return yield* conflict(
          "A staged VIN is still owned by a preserved yard. Resolve its ownership before publishing.",
        );
      const directory = yield* reconcileCensusYards(plan, claimAt, keptVinsByYard);

      const [seen] = yield* sql<{
        n: number;
      }>`SELECT count(DISTINCT vin)::integer AS n FROM inventory.source_census_observation WHERE ${key}`;

      if (!seen) return yield* conflict("Unable to verify source-wide donor observations.");
      yield* sql`INSERT INTO inventory.source_census_published_yard(source,day,run_id,code,disposition,accepted,observed)
      SELECT ${source},${day}::date,${runId},y.code,y.disposition,coalesce(v.n,0),coalesce(o.n,0)
      FROM ${roster} LEFT JOIN (SELECT code,count(*) AS n FROM inventory.source_census_vehicle WHERE ${key} GROUP BY code) v ON v.code=y.code
      LEFT JOIN (SELECT code,count(*) AS n FROM inventory.source_census_observation WHERE ${key} GROUP BY code) o ON o.code=y.code`;
      yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at)
      SELECT source,code,day,${plan.startedAt},${identity.closureSha256},accepted,observed,${time.ms}
      FROM inventory.source_census_published_yard WHERE ${key} AND disposition='accepted' AND accepted>0
      ON CONFLICT (source, yard, day) DO UPDATE SET
        (started_at, digest, accepted, observed, committed_at) =
        (excluded.started_at, excluded.digest, excluded.accepted, excluded.observed, excluded.committed_at)
      WHERE excluded.committed_at > inventory.crawl_publication.committed_at`;

      const sealed = {
        ...identity,
        accepted: actual.n,
        observed: seen.n,
        yards: plan.yards.filter((y) => y.disposition === "accepted").length,
        committedAt: time.ms,
      };

      yield* sql`UPDATE inventory.source_census SET receipt=${JSON.stringify(sealed)}::jsonb WHERE ${key}`;

      const [count] = yield* sql<{
        verified: boolean;
      }>`SELECT search.verify_default_count() AS verified`;

      if (!count?.verified)
        return yield* conflict(
          "The search counts could not be verified, so nothing was saved. Apply migration 77_verify_from_yard_points if it is missing. Otherwise the search index is empty: rebuild it.",
        );
      const directoryCommit = { ...directory, committedAt: time.ms };
      yield* publishYardDirectory(
        clock ? { ...directoryCommit, ordinaryCheckedAt: clock.commitStartedAt } : directoryCommit,
      );
      // The source's immutable archive and normalized part hashes survive release.
      yield* sql`DELETE FROM inventory.source_census_vehicle WHERE ${key}`;
      yield* sql`DELETE FROM inventory.source_census_observation WHERE ${key}`;
      yield* sql`DELETE FROM inventory.source_census_yard WHERE ${key}`;

      return sealed;
    }),
  );
});

export const publishSourceCensus = (
  identity: CensusIdentity,
  options?: PublishSourceCensusOptions,
) => withSaveTiming(identity.source, saveSourceCensus(identity, options));

/** A save that ran elsewhere and was refused. Its message is the refusal as text. */
export class SourceCensusRefused extends Schema.TaggedError<SourceCensusRefused>()(
  "SourceCensusRefused",
  { message: Schema.String },
) {
  override toString() {
    return this.message;
  }
}

export type SaveSourceCensus = (
  identity: CensusIdentity,
  options?: PublishSourceCensusOptions & {
    /** When the crawler gives up. A save elsewhere must have rolled back by then. */
    readonly deadlineMs?: number;
  },
) => Effect.Effect<
  typeof CensusReceipt.Type,
  Effect.Error<ReturnType<typeof publishSourceCensus>> | SourceCensusRefused,
  SqlClient.SqlClient
>;
