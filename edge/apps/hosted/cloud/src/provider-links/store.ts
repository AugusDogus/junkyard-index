import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { evaluate, RecordedSource } from "./status.ts";

export const statusResponse = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const sources = yield* Schema.decodeUnknownEffect(Schema.Array(RecordedSource))(
    yield* sql`SELECT source,outcome,streak,since::text,checked_at::text AS "checkedAt",detail
      FROM inventory.provider_link_check ORDER BY source COLLATE "C"`,
  );

  const report = evaluate(sources, new Date(yield* Clock.currentTimeMillis));

  return yield* HttpServerResponse.json(report, {
    status: report.status === "healthy" ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
});

/** Replaying or retrying an observation must never advance its clock or streak. */
export const importLegacyReport = (response: Response) =>
  Effect.gen(function* () {
    if (response.status !== 200 && response.status !== 503)
      return yield* Effect.fail(
        new Error("Legacy provider-link status returned HTTP " + response.status),
      );
    const body = yield* Effect.tryPromise(() => response.json());

    const { sources } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ sources: Schema.Array(RecordedSource) }),
    )(body);

    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO inventory.provider_link_check AS stored (source,outcome,streak,since,checked_at,detail)
    SELECT source,outcome,streak,since,"checkedAt",detail FROM jsonb_to_recordset(${JSON.stringify(sources)}::jsonb)
      AS r(source text,outcome text,streak int,since timestamptz,"checkedAt" timestamptz,detail jsonb)
    ON CONFLICT (source) DO UPDATE SET outcome=excluded.outcome,streak=excluded.streak,since=excluded.since,
      checked_at=excluded.checked_at,detail=excluded.detail WHERE excluded.checked_at > stored.checked_at`;
  });
