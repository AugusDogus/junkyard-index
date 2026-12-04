import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { NativeAttempt } from "./contract.ts";
import { sha256 } from "./body.ts";
import type { StoredDocument } from "./access.ts";

const stored = Schema.Struct({
  status: Schema.Int,
  contentType: Schema.String,
  bytes: Schema.Natural,
  sha256: Schema.String,
});

const observation = Schema.Struct({
  status: Schema.Int,
  admittedAt: Schema.String,
  finishedAt: Schema.String,
  document: Schema.NullOr(stored),
});

export const nativeAuthority = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const identity = (a: NativeAttempt) => sql`
    n.attempt_id=${a.attemptId}::uuid AND a.stack=${a.stack}
    AND (a.admitted_at AT TIME ZONE 'UTC')::date=${a.day}::date
    AND n.source=${a.source} AND n.method=${a.method}
    AND n.target_sha256=${sha256(a.url)} AND n.request_body_sha256=${a.requestBodySha256}
    AND n.local_yards=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(a.localYards)}::jsonb))
    AND NOT EXISTS (SELECT 1 FROM crawl_budget.native_observation o WHERE o.attempt_id=n.attempt_id)
    AND n.run_id=${a.runId}::uuid AND n.logical_key_sha256=${a.logicalKeySha256}`;

  const pending = (a: NativeAttempt) =>
    sql`SELECT 1 FROM crawl_budget.native_attempt n
    JOIN crawl_budget.attempt a ON a.id=n.attempt_id
    WHERE ${identity(a)} AND a.finished_at IS NULL`.pipe(Effect.map((rows) => rows.length === 1));

  const pendingDocument = (a: NativeAttempt) =>
    Effect.gen(function* () {
      const rows = yield* sql`SELECT d.status,d.content_type AS "contentType",d.bytes,d.sha256
        FROM crawl_budget.native_attempt n JOIN crawl_budget.attempt a ON a.id=n.attempt_id
        JOIN crawl_budget.native_document d ON d.attempt_id=n.attempt_id
        WHERE ${identity(a)} AND a.finished_at IS NULL`;

      const [document] = yield* Schema.decodeUnknownEffect(Schema.Array(stored))(rows);

      return document ?? null;
    });

  const accept = (a: NativeAttempt, r: StoredDocument) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${a.attemptId}, 35))`;

        const lock =
          yield* sql`SELECT 1 FROM crawl_budget.native_attempt n JOIN crawl_budget.attempt a ON a.id=n.attempt_id
      WHERE ${identity(a)} AND a.finished_at IS NULL FOR UPDATE OF a`;

        if (lock.length !== 1) return false;
        yield* sql`INSERT INTO crawl_budget.native_document (attempt_id,status,content_type,bytes,sha256)
      VALUES (${a.attemptId}::uuid,${r.status},${r.contentType},${r.bytes},${r.sha256})
      ON CONFLICT (attempt_id) DO NOTHING`;

        const stored =
          yield* sql`SELECT 1 FROM crawl_budget.native_document WHERE attempt_id=${a.attemptId}::uuid
      AND status=${r.status} AND content_type=${r.contentType} AND bytes=${r.bytes} AND sha256=${r.sha256}`;

        return stored.length === 1;
      }),
    );

  const finished = (a: NativeAttempt) =>
    Effect.gen(function* () {
      const rows = yield* sql`SELECT (a.outcome->>'status')::int AS status,
      to_char(a.admitted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "admittedAt",
      to_char(a.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "finishedAt",
      CASE WHEN d.attempt_id IS NOT NULL THEN jsonb_build_object('status',d.status,'contentType',d.content_type,'bytes',d.bytes,'sha256',d.sha256) END AS document
      FROM crawl_budget.native_attempt n JOIN crawl_budget.attempt a ON a.id=n.attempt_id
      LEFT JOIN crawl_budget.native_document d ON d.attempt_id=n.attempt_id
      WHERE ${identity(a)} AND a.finished_at >= a.admitted_at
        AND a.outcome->>'kind'='response' AND a.outcome->'challenge'='false'::jsonb`;

      if (!rows.length) return null;
      const [result] = yield* Schema.decodeUnknownEffect(Schema.Tuple([observation]))(rows);

      return result;
    });

  return { pending, pendingDocument, accept, finished };
});
