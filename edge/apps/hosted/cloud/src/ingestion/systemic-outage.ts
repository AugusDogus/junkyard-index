import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";
import type { IngestionDay } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { isCheckpointResumeError } from "./schedule.ts";

const SYSTEMIC_OUTAGE_THRESHOLD = 10;
export const SYSTEMIC_OUTAGE_WINDOW_MS = 30 * 60 * 1000;
const SYSTEMIC_OUTAGE_SAMPLE_LIMIT = 10;
export const SYSTEMIC_OUTAGE_ALERT_PREFIX = "alerts/systemic-outage/v1/";
const MAX_NORMALIZED_ERROR_CHARS = 240;

const SORTED_SOURCE_NAMES = [...IngestionSource.literals].sort((a, b) => b.length - a.length);
const SOURCE_NAME_RE = new RegExp(`\\b(?:${SORTED_SOURCE_NAMES.join("|")})\\b`, "giu");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function normalizeSystemicError(error: string, source?: string): string {
  let normalized = error.replace(/\s+/gu, " ").trim();

  if (normalized.length === 0) return "";

  // Strip worker/placement/ray transport metadata so identical root errors
  // across colos and requests cluster together cleanly.
  normalized = normalized.replace(/\s*\[HTTP worker(?::[^\]]*)?\]/giu, "");
  normalized = normalized.replace(
    /\s*\((?:(?:cf-placement|cf-ray|upstream-cf-ray)=[^),]+(?:,\s*)?)+\)/giu,
    "",
  );
  normalized = normalized.replace(
    /\b(?:upstream-)?cf-ray=[a-f0-9]+(?:-[a-z]{3})?\b/giu,
    "cf-ray=<ray>",
  );
  normalized = normalized.replace(
    /\bray(?:\s+id)?[:=]\s*[a-f0-9]+(?:-[a-z]{3})?\b/giu,
    "ray=<ray>",
  );

  // Strip run IDs, slot names, UUIDs, ISO timestamps/dates, and hex tokens.
  normalized = normalized.replace(
    /\b(?:cf|auto|smoke)-[a-z0-9-]+-\d{4}-\d{2}-\d{2}-[a-z0-9-]+\b/giu,
    "<run>",
  );
  normalized = normalized.replace(/\b(?:pool|http)-(?:large-)?\d+\b/giu, "<slot>");
  normalized = normalized.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu,
    "<uuid>",
  );
  normalized = normalized.replace(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/giu,
    "<ts>",
  );
  normalized = normalized.replace(
    /\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/giu,
    "<ts>",
  );
  normalized = normalized.replace(/\b\d{4}-\d{2}-\d{2}\b/gu, "<date>");
  normalized = normalized.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/giu, "<hex>");

  // Strip per-source names.
  if (source !== undefined && source.trim().length > 0) {
    normalized = normalized.replace(
      new RegExp(`\\b${escapeRegExp(source.trim())}\\b`, "giu"),
      "<source>",
    );
  }

  normalized = normalized.replace(SOURCE_NAME_RE, "<source>");

  // Preserve HTTP status codes (e.g. HTTP 503 vs HTTP 500 vs HTTP 403) while
  // stripping volatile numeric values (durations, counts, timestamps, ports).
  normalized = normalized.replace(/\bHTTP\s+(\d{3})\b/giu, "http_status_$1");
  normalized = normalized.replace(/\b\d+(?:\.\d+)?(ms|s|m|h)\b/giu, "<num>$1");
  normalized = normalized.replace(/\b\d+(?:\.\d+)?\b/gu, "<num>");
  normalized = normalized.replace(/\bhttp_status_(\d{3})\b/giu, "http $1");

  return normalized.toLowerCase().replace(/\s+/gu, " ").trim().slice(0, MAX_NORMALIZED_ERROR_CHARS);
}

export function hashSystemicError(normalizedError: string): string {
  return createHash("sha256").update(normalizedError).digest("hex").slice(0, 16);
}

export function systemicOutageAlertKey(day: typeof IngestionDay.Type, errorHash: string): string {
  return `${SYSTEMIC_OUTAGE_ALERT_PREFIX}${day}/${errorHash}.json`;
}

const RecentFailedSourceRow = Schema.Struct({
  source: Schema.NonEmptyString,
  lastError: Schema.String,
  lastCompletedAt: Schema.Number,
});

interface SystemicOutageCluster {
  readonly day: typeof IngestionDay.Type;
  readonly errorHash: string;
  readonly normalizedError: string;
  readonly count: number;
  readonly windowMinutes: number;
  readonly sampleSources: readonly string[];
}

const listRecentFailedSourceErrors = Effect.fnUntraced(function* (
  day: typeof IngestionDay.Type,
  windowStartMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT
    source,
    last_error AS "lastError",
    last_completed_at::float8 AS "lastCompletedAt"
    FROM inventory.ingestion_source_day
    WHERE day = ${day}::date
      AND failed_attempts > 0
      AND NOT published
      AND last_error IS NOT NULL
      AND last_completed_at IS NOT NULL
      AND last_completed_at >= ${windowStartMs}
    ORDER BY last_completed_at DESC, source ASC`;

  return yield* Schema.decodeUnknownEffect(Schema.Array(RecentFailedSourceRow))(rows);
});

export const detectSystemicOutageCluster = Effect.fnUntraced(function* (params: {
  readonly day: typeof IngestionDay.Type;
  readonly source: IngestionSource;
  readonly error: string;
  readonly nowMs: number;
  readonly threshold?: number;
  readonly windowMs?: number;
}) {
  if (isCheckpointResumeError(params.error)) return null;

  const normalizedTarget = normalizeSystemicError(params.error, params.source);

  if (normalizedTarget.length === 0) return null;

  const threshold = params.threshold ?? SYSTEMIC_OUTAGE_THRESHOLD;
  const windowMs = params.windowMs ?? SYSTEMIC_OUTAGE_WINDOW_MS;
  const windowStartMs = params.nowMs - windowMs;

  const rows = yield* listRecentFailedSourceErrors(params.day, windowStartMs);
  const matchingSources = new Set<string>();

  for (const row of rows) {
    if (isCheckpointResumeError(row.lastError)) continue;

    if (normalizeSystemicError(row.lastError, row.source) === normalizedTarget) {
      matchingSources.add(row.source);
    }
  }

  if (matchingSources.size < threshold) return null;

  const errorHash = hashSystemicError(normalizedTarget);

  return {
    day: params.day,
    errorHash,
    normalizedError: normalizedTarget,
    count: matchingSources.size,
    windowMinutes: Math.round(windowMs / 60_000),
    sampleSources: [...matchingSources].slice(0, SYSTEMIC_OUTAGE_SAMPLE_LIMIT),
  } satisfies SystemicOutageCluster;
});

function claimSystemicOutageAlert(
  bucket: HandoffBucket,
  cluster: SystemicOutageCluster,
  nowMs: number,
): Effect.Effect<boolean, unknown> {
  const key = systemicOutageAlertKey(cluster.day, cluster.errorHash);

  const body = JSON.stringify({
    version: 1,
    day: cluster.day,
    errorHash: cluster.errorHash,
    normalizedError: cluster.normalizedError,
    count: cluster.count,
    windowMinutes: cluster.windowMinutes,
    sampleSources: cluster.sampleSources,
    alertedAt: nowMs,
  });

  return bucket
    .put(key, body, {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagDoesNotMatch: "*" },
    })
    .pipe(
      Effect.provide(RuntimeContext.phantom),
      // Cloudflare R2 returns `null` when `onlyIf: { etagDoesNotMatch: "*" }`
      // finds an existing object, meaning this (day, errorHash) already alerted.
      Effect.map((written) => written !== null),
    );
}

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
  readonly emitWebhook: (input: SystemicOutageWebhookPayload) => Effect.Effect<void>;
  readonly reportedKeys?: Set<string>;
  readonly threshold?: number;
  readonly windowMs?: number;
}) {
  return yield* Effect.gen(function* () {
    if (isCheckpointResumeError(params.error)) return false;

    const normalizedTarget = normalizeSystemicError(params.error, params.source);

    if (normalizedTarget.length === 0) return false;

    const errorHash = hashSystemicError(normalizedTarget);
    const dedupKey = `${params.day}:${errorHash}`;

    if (params.reportedKeys?.has(dedupKey)) return false;

    const cluster = yield* detectSystemicOutageCluster({
      day: params.day,
      source: params.source,
      error: params.error,
      nowMs: params.nowMs,
      ...(params.threshold !== undefined ? { threshold: params.threshold } : undefined),
      ...(params.windowMs !== undefined ? { windowMs: params.windowMs } : undefined),
    });

    if (cluster === null) return false;

    const claimed = yield* claimSystemicOutageAlert(params.bucket, cluster, params.nowMs);
    params.reportedKeys?.add(dedupKey);

    if (!claimed) return false;

    yield* params.emitWebhook({
      event: "ingestion.systemic_outage",
      key: dedupKey,
      data: {
        day: cluster.day,
        errorHash: cluster.errorHash,
        normalizedError: cluster.normalizedError,
        count: cluster.count,
        windowMinutes: cluster.windowMinutes,
        sampleSources: cluster.sampleSources,
      },
    });

    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Systemic outage alert check failed (fail-open)", {
            source: params.source,
            day: params.day,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(false)),
    ),
  );
});
