import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { evaluate, RecordedSource, storedSource, readDetail, type SourceResult } from "./status.ts";

export const cachedProviderLinkStatus = () => {
  let cached: { until: number; sources: readonly RecordedSource[] } | undefined;

  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    if (!cached || now >= cached.until) {
      const sql = yield* SqlClient.SqlClient;

      const rows = yield* Schema.decodeUnknownEffect(Schema.Array(storedSource))(
        yield* sql`SELECT source,outcome,streak,since::text,checked_at::text AS "checkedAt",detail
      FROM inventory.provider_link_check ORDER BY source COLLATE "C"`,
      );

      cached = {
        until: now + 600_000,
        sources: rows.map((row) => ({ ...row, detail: readDetail(row.detail) })),
      };
    }

    const report = evaluate(cached.sources, new Date(now));

    return yield* HttpServerResponse.json(report, {
      status: report.status === "healthy" ? 200 : 503,
      headers: { "cache-control": "no-store" },
    });
  });
};

/** Replaying or retrying an observation must never advance its clock or streak. */
export const importLegacyReport = (response: Response, scheduledAt: number) =>
  Effect.gen(function* () {
    if (response.status !== 200 && response.status !== 503)
      return yield* Effect.fail(
        new Error("Legacy provider-link status returned HTTP " + response.status),
      );
    const body = yield* Effect.tryPromise(() => response.json());

    const { sources } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ sources: Schema.Array(RecordedSource) }),
    )(body);

    const nextDay = (Math.floor(scheduledAt / 86_400_000) + 1) * 86_400_000;

    if (sources.some((row) => row.checkedAt.getTime() >= nextDay))
      return yield* Effect.fail(
        new Error("The ordinary report has advanced past the scheduled UTC day."),
      );

    if (!sources.some((row) => row.checkedAt.getTime() >= scheduledAt))
      return yield* Effect.fail(
        new Error("The ordinary monitor has not recorded this day's run yet."),
      );

    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO inventory.provider_link_check AS stored (source,outcome,streak,since,checked_at,detail)
    SELECT source,outcome,streak,since,"checkedAt",detail FROM jsonb_to_recordset(${JSON.stringify(sources)}::jsonb)
      AS r(source text,outcome text,streak int,since timestamptz,"checkedAt" timestamptz,detail jsonb)
    ON CONFLICT (source) DO UPDATE SET outcome=excluded.outcome,streak=excluded.streak,since=excluded.since,
      checked_at=excluded.checked_at,detail=excluded.detail WHERE excluded.checked_at > stored.checked_at`;
  });

export const recordResults = (results: readonly SourceResult[], at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const timestamp = new Date(at).toISOString();
    yield* sql`INSERT INTO inventory.provider_link_check AS stored(source,outcome,detail,streak,since,checked_at)
      SELECT source,outcome,detail,1,${timestamp}::timestamptz,${timestamp}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(results)}::jsonb) AS r(source text,outcome text,detail jsonb)
      ON CONFLICT(source) DO UPDATE SET outcome=excluded.outcome, detail=excluded.detail, checked_at=excluded.checked_at,
        streak=CASE WHEN stored.outcome=excluded.outcome THEN stored.streak+1 ELSE 1 END,
        since=CASE WHEN stored.outcome=excluded.outcome THEN stored.since ELSE excluded.since END
      WHERE excluded.checked_at>stored.checked_at`;
  });
