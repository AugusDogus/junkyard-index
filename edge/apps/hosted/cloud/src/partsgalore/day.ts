import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Completion } from "../crawl-budget/protocol.ts";
import { sha256 } from "../native-archive/body.ts";
import { digest, uuid, type NativeAttempt } from "../native-archive/contract.ts";

export const partsGalore = singleCatalogSources.partsgalore;
export const partsGaloreHost = new URL(partsGalore.url).hostname;

const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export const PartsGaloreDemand = Schema.Struct({ day: Day, runId: uuid });

const Enrollment = Schema.Struct({
  ...PartsGaloreDemand.fields,
  attemptId: uuid,
  previousRunId: Schema.NonEmptyString,
  previousDigest: digest,
  previousPublishedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  previousAccepted: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const partsGaloreEnrollment = Effect.fnUntraced(function* (day: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT day::text AS day, run_id::text AS "runId",
    attempt_id::text AS "attemptId", previous_run_id AS "previousRunId",
    previous_digest AS "previousDigest", previous_published_at::float8 AS "previousPublishedAt",
    previous_accepted AS "previousAccepted"
    FROM crawl_budget.partsgalore_day WHERE day=${day}::date`;

  const [result] = yield* Schema.decodeUnknownEffect(Schema.Array(Enrollment))(rows);

  return result ?? null;
});

export type PartsGaloreEnrollment = typeof Enrollment.Type;

export const partsGaloreAttempt = (enrollment: PartsGaloreEnrollment): NativeAttempt => ({
  source: "partsgalore",
  stack: "cloudflare",
  day: enrollment.day,
  runId: enrollment.runId,
  attemptId: enrollment.attemptId,
  url: partsGalore.url,
  method: "GET",
  localYards: [partsGalore.yard.code],
  logicalKeySha256: sha256("partsgalore/ordinary/v1/" + enrollment.day),
  requestBodySha256: sha256(""),
});

export const partsGaloreAttemptOutcome = Effect.fnUntraced(function* (attemptId: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT outcome FROM crawl_budget.attempt
    WHERE id=${attemptId}::uuid AND stack='cloudflare' AND host_scope=${"host:" + partsGaloreHost}`;

  const [attempt] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ outcome: Schema.NullOr(Completion.fields.outcome) })),
  )(rows);

  return !attempt ? null : (attempt.outcome ?? { kind: "pending" as const });
});
