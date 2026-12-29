import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";
import type { IngestionDay } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { isCheckpointResumeError } from "./schedule.ts";

export const SYSTEMIC_OUTAGE_WINDOW_MS = 30 * 60 * 1000;
export const SYSTEMIC_OUTAGE_ALERT_PREFIX = "alerts/systemic-outage/v1/";

const SOURCE_RE = new RegExp(
  `\\b(?:${[...IngestionSource.literals].sort((a, b) => b.length - a.length).join("|")})\\b`,
  "giu",
);

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\s*\[HTTP worker(?::[^\]]*)?\]|\s*\((?:(?:cf-placement|cf-ray|upstream-cf-ray)=[^),]+(?:,\s*)?)+\)/giu,
    "",
  ],
  [/\s*\[internal retry \d+\/\d+\]/giu, ""],
  [/\b(?:(?:upstream-)?cf-ray=|ray(?:\s+id)?[:=]\s*)[a-f0-9]+(?:-[a-z]{3})?\b/giu, "ray=<ray>"],
  [/\bhttps?:\/\/[^\s)\]"']+/giu, "<url>"],
  [/\b(?:cf|auto|smoke)-[a-z0-9-]+-\d{4}-\d{2}-\d{2}-[a-z0-9-]+\b/giu, "<run>"],
  [/\b(?:pool|http)-(?:large-)?\d+\b/giu, "<slot>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "<uuid>"],
  [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/giu, "<ts>"],
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/giu, "<hex>"],
  [SOURCE_RE, "<source>"],
  [/\b(HTTP|status(?:\s+code)?)(\s*[:=]?\s*)([1-5]\d{2})\b/giu, "$1$2code_$3"],
  [/\b(received|error)(\s*[:=]?\s*)([45]\d{2})\b/giu, "$1$2code_$3"],
  [/(\()([45]\d{2})(\))/gu, "$1code_$2$3"],
  [/\b\d+(?:\.\d+)?(ms|s|m|h)?\b/giu, "<num>$1"],
  [/\bcode_(\d{3})\b/giu, "$1"],
];

export function normalizeSystemicError(error: string): string {
  let text = error.replace(/\s+/gu, " ").trim();

  if (text.length === 0) return "";

  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);

  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

export const hashSystemicError = (normalized: string) =>
  createHash("sha256").update(normalized).digest("hex").slice(0, 16);

export const systemicOutageAlertKey = (day: typeof IngestionDay.Type, hash: string) =>
  `${SYSTEMIC_OUTAGE_ALERT_PREFIX}${day}/${hash}.json`;

const FailedRow = Schema.Struct({ source: Schema.NonEmptyString, lastError: Schema.String });

export type SystemicOutageWebhookPayload = Extract<
  OpsWebhookInput,
  { readonly event: "ingestion.systemic_outage" }
>;

export const checkAndReportSystemicOutage = Effect.fnUntraced(function* (params: {
  readonly day: typeof IngestionDay.Type;
  readonly source: IngestionSource;
  readonly error: string;
  readonly nowMs: number;
  readonly bucket: HandoffBucket;
  readonly emitWebhook: (input: SystemicOutageWebhookPayload) => Effect.Effect<boolean>;
  readonly reportedKeys?: Set<string>;
}) {
  return yield* Effect.gen(function* () {
    if (isCheckpointResumeError(params.error)) return false;

    const normalizedFull = normalizeSystemicError(params.error);

    if (normalizedFull.length === 0) return false;

    const errorHash = hashSystemicError(normalizedFull);
    const dedupKey = `${params.day}:${errorHash}`;

    if (params.reportedKeys?.has(dedupKey)) return false;

    const sql = yield* SqlClient.SqlClient;
    const windowStart = params.nowMs - SYSTEMIC_OUTAGE_WINDOW_MS;

    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(FailedRow))(
      yield* sql`SELECT source, last_error AS "lastError" FROM inventory.ingestion_source_day
        WHERE day = ${params.day}::date AND NOT published
          AND last_error IS NOT NULL AND last_completed_at >= ${windowStart}
        ORDER BY last_completed_at DESC, source ASC`,
    );

    const sources = new Set<string>();

    for (const row of rows) {
      if (
        !isCheckpointResumeError(row.lastError) &&
        normalizeSystemicError(row.lastError) === normalizedFull
      ) {
        sources.add(row.source);
      }
    }

    if (sources.size < 10) return false;

    const data = {
      day: params.day,
      errorHash,
      normalizedError: normalizedFull.slice(0, 240),
      count: sources.size,
      windowMinutes: 30,
      sampleSources: [...sources].slice(0, 10),
    };

    const key = systemicOutageAlertKey(params.day, errorHash);

    const written = yield* params.bucket
      .put(key, JSON.stringify({ ...data, alertedAt: params.nowMs }), {
        httpMetadata: { contentType: "application/json" },
        onlyIf: { etagDoesNotMatch: "*" },
      })
      .pipe(Effect.provide(RuntimeContext.phantom));

    if (written === null) return false;

    const releaseClaim = params.bucket.delete
      ? params.bucket.delete(key).pipe(Effect.provide(RuntimeContext.phantom), Effect.ignore)
      : Effect.void;

    const delivered = yield* params
      .emitWebhook({ event: "ingestion.systemic_outage", key: dedupKey, data })
      .pipe(
        Effect.onInterrupt(() => releaseClaim),
        Effect.catchCause((c) =>
          Cause.hasInterruptsOnly(c) ? Effect.interrupt : Effect.succeed(false),
        ),
      );

    if (delivered) {
      params.reportedKeys?.add(dedupKey);

      return true;
    }

    yield* releaseClaim;

    return false;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Systemic outage alert failed (fail-open)", {
            source: params.source,
            day: params.day,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(false)),
    ),
  );
});
