import {
  deriveSharedOriginConcurrencyByGroup,
  deriveSharedOriginGroupBySource,
} from "@junkyard-index/inventory/shared-upstream-servers";
import { activeIngestionSources, IngestionSource } from "@junkyard-index/inventory/source";
import { Option, Schema } from "effect";
import type { IngestionSourceDay } from "./contracts.ts";

export const EXTERNAL_FAILURE_ALERT_THRESHOLD = 3;
export const MAX_CHECKPOINT_ATTEMPTS_PER_DAY = 96;
export const MAX_CONCURRENT_LARGE_SOURCES = 2;
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/**
 * Fresh (<=36h) active soft-deadline checkpoints drain ahead of untouched
 * fresh sources up to this attempt count (~2.5h of 15m ticks, covering 1h-3h
 * census lifetimes) before yielding to untouched fresh sources. Stale (>36h)
 * checkpoints never demote at this threshold so overdue crawls finish instead
 * of missing UTC midnight repeatedly.
 */
export const MARATHON_CHECKPOINT_ATTEMPTS = 10;
export const RETRY_DELAY_MS = 2 * 60 * 60 * 1000;
export const REFUSAL_RETRY_BASE_DELAY_MS = 4 * 60 * 60 * 1000;
export const REFUSAL_RETRY_MAX_DELAY_MS = 12 * 60 * 60 * 1000;

export const INTERNAL_RETRY_BACKOFF_MS: readonly [number, number, number, number] = [
  2 * 60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
];

export const INTERNAL_RETRY_DELAY_MS = INTERNAL_RETRY_BACKOFF_MS[0];
export const MAX_CONSECUTIVE_INTERNAL_RETRIES = INTERNAL_RETRY_BACKOFF_MS.length;
const INTERNAL_RETRY_DEMOTION_THRESHOLD = 2;
export const CHECKPOINT_RESUME_DELAY_MS = 15 * 1000;
export const CONTAINER_UNAVAILABLE_COOLDOWN_MS = 60 * 1000;
export const MAX_CONTAINER_UNAVAILABLE_DEFERRALS = 6;
export const STORAGE_UNAVAILABLE_COOLDOWN_MS = 60 * 1000;
export const MAX_STORAGE_UNAVAILABLE_DEFERRALS = 6;
export const MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES = 2;
export const MAX_CHECKPOINT_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_EXPLICIT_SUPPLIER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const IN_FLIGHT_CONFLICT_WINDOW_MS = 20 * 60 * 1000;

/**
 * Age after which an unresolved in-flight attempt (`last_completed_at IS NULL`
 * and `last_error IS NULL`) is unambiguously dead and eligible for atomic
 * takeover. Strictly greater than both the enforced hard pass timeout (13m +
 * 30s cleanup) and Cloudflare's 15m wall-clock ceiling for cron / DO alarms,
 * and aligned with `IN_FLIGHT_CONFLICT_WINDOW_MS` so shared-origin group locks
 * and self-takeover release together.
 */
export const STALE_IN_FLIGHT_TAKEOVER_MS = 20 * 60 * 1000;

/**
 * Window during which an unresolved large source counts as actively in-flight
 * toward `MAX_CONCURRENT_LARGE_SOURCES`. Kept strictly above
 * `PASS_OUTER_TIMEOUT_MS` (13.5m) and aligned with `STALE_IN_FLIGHT_TAKEOVER_MS`
 * (20m) so a new large source cannot start while a long pass is still running.
 */
export const LARGE_IN_FLIGHT_WINDOW_MS = 20 * 60 * 1000;
export const CHECKPOINT_RESUME_ERROR = "Pass soft deadline reached; checkpoint saved for resume.";

/**
 * Sources that share an upstream origin/rate-limit backend across separate
 * container instances, derived from `@junkyard-index/inventory/shared-upstream-servers`
 * (the same canonical host/server registry used by `src/server/ingestion/shared-provider-host.ts`).
 * Concurrent executions within each group are capped by
 * `sharedOriginConcurrencyLimit(group)` (default `1`; `2` for `urg:aws`).
 */
const SHARED_ORIGIN_GROUP_BY_SOURCE: ReadonlyMap<IngestionSource, string> = (() => {
  const derived = new Map<IngestionSource, string>();

  for (const [source, group] of deriveSharedOriginGroupBySource()) {
    const matched = IngestionSource.literals.find((candidate) => candidate === source);

    if (!matched) {
      throw new Error(
        `Shared upstream server source "${source}" in group "${group}" is not a valid IngestionSource.`,
      );
    }

    derived.set(matched, group);
  }

  return derived;
})();

const SHARED_ORIGIN_SOURCES_BY_GROUP: ReadonlyMap<string, readonly IngestionSource[]> = (() => {
  const byGroup = new Map<string, IngestionSource[]>();

  for (const [source, group] of SHARED_ORIGIN_GROUP_BY_SOURCE) {
    const existing = byGroup.get(group);

    if (existing) existing.push(source);
    else byGroup.set(group, [source]);
  }

  return byGroup;
})();

const SHARED_ORIGIN_CONCURRENCY_BY_GROUP: ReadonlyMap<string, number> =
  deriveSharedOriginConcurrencyByGroup();

export function sharedOriginGroup(source: IngestionSource): string | null {
  return SHARED_ORIGIN_GROUP_BY_SOURCE.get(source) ?? null;
}

export function sharedOriginGroupSources(group: string): readonly IngestionSource[] {
  return SHARED_ORIGIN_SOURCES_BY_GROUP.get(group) ?? [];
}

const NEGATED_REFUSAL_RE = /\bwithout\s+(?:an?\s+)?(?:HTTP\s*[:=]?\s*)?(?:403|429)\b/giu;

const REFUSAL_HTTP_403_OR_429_RE =
  /\b(?:HTTP\s*[:=]?\s*(?:403|429)|received\s+(?:HTTP\s*)?(?:403|429)|status(?:\s+code)?\s*[:=]?\s*(?:403|429)|403\s+Forbidden|429\s+Too\s+Many\s+Requests)\b/iu;

const RUNNER_HTTP_ENVELOPE_RE =
  /^(?:Container|HTTP worker)(?:\s*\([^)]*\))?\s+returned HTTP (\d{3})(?:\.|:\s*([\s\S]*))?$/iu;

const JSON_ERROR_PREFIX_RE = /^\{\s*"error"\s*:\s*"/u;
const INTERNAL_RETRY_SUFFIX_RE = /\s*\[internal retry (\d+)\/(\d+)\]$/u;
const INTERNAL_RETRY_CAP_EXCEEDED_RE = /^Internal retry cap \(\d+\) exceeded:/u;

const NON_RETRYABLE_SQL_RE =
  /(?:\bNon-retryable SQL error\b|\b(?:AuthenticationError|AuthorizationError|ConstraintError|SqlSyntaxError|UniqueViolation)\b)/iu;

const CHUNK_DEADLINE_RE =
  /\b(?:chunk\s+deadline|soft\s+deadline|ChunkWallBudgetExceeded|(?:chunk|crawl)\s+(?:deadline|budget|wall\s+budget)\s+(?:exceeded|reached|fell\s+below)|chunk\s+limit\s+(?:exceeded|(?:was\s+)?reached)|(?:two|three)-minute\s+(?:chunk\s+|native\s+GET\s+)?(?:limit|deadline|budget)\s+exceeded|exceeded\s+(?:its\s+)?(?:(?:two|three)-minute\s+)?chunk\s+(?:deadline|budget|limit))\b/iu;

const INTERNAL_RUNNER_RE =
  /(?:\bContainer chunk request failed:|\bIngestion container (?:request|Durable Object|health check|warmup|engine fetch)|\bIngestion HTTP runner (?:Worker|engine fetch)|\bAutonomous container (?:startRun|checkpointAndStop)|\bAutonomous coordinator callback\b|\bExternal engine (?:fetch request|health check) failed|\bRemote (?:http|proxy) engine fetch (?:stalled|temporarily unavailable)|\bContainer batch continuation expired|\bNoContainerInstanceError\b|No container instance available|\bDurable Object (?:reset|overloaded|is overloaded|was reset|failed)|\bThe Durable Object's code has been updated|\bWorker exceeded (?:CPU|memory|resource) limits?|\bexceeded (?:CPU time|memory) limit|\bLost start before first heartbeat\b|\bMissed heartbeat >)/iu;

const INTERNAL_STORAGE_RE =
  /(?:\bAutonomous R2 storage proxy\b|\b(?:GET|PUT|DELETE)\s+\S*\/storage\/\S*\s+\((?:500|502|503|504)\)|\bFailed to (?:read|write|flush|load|save|store|delete|open|list)\b[^\n]*\b(?:from|to|in)\s+R2\b|\bR2\s+(?:part|storage|checkpoint|put|get|read|write|error|unavailable|timeout|conditional\s+PUT)\b|\b(?:R2Error|PartStoreError|StreamedPartStorageError)\b|\bMissing R2 part\b|\bstorage unavailable\b)/iu;

const INTERNAL_DATABASE_RE =
  /(?:\b(?:SqlError|Hyperdrive|PostgresError|LockTimeoutError|StatementTimeoutError|DeadlockError|SerializationError)\b|\bFailed to connect to Postgres\b|\bSQLSTATE\s+(?:08\w{3}|53\w{3}|55P03|57014|40001|40P01)\b|\bECONNREFUSED\b[^\n]*:5432\b|\b(?:too many clients already|remaining connection slots are reserved|terminating connection due to administrator command|the database system is starting up|pg_advisory|Connection terminated unexpectedly)\b|\bPublish timed out after max attempts\.)/iu;

type InternalFailureReason = "chunk_deadline" | "runner" | "storage" | "database";

export type IngestionFailureClass =
  | { readonly kind: "checkpoint" }
  | { readonly kind: "internal"; readonly reason: InternalFailureReason }
  | { readonly kind: "external_refusal" }
  | { readonly kind: "external" };

const decodeJsonErrorField = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

function unwrapJsonErrorEnvelope(raw: string) {
  const trimmed = raw.trim();

  if (!trimmed.startsWith("{")) return { isJsonError: false, text: trimmed };

  const decoded = decodeJsonErrorField(trimmed);

  if (Option.isSome(decoded)) return { isJsonError: true, text: decoded.value.error };

  // container-client truncates response bodies at 750 chars, which can clip the
  // closing quote/brace of a long `{"error":"..."}` JSON payload from our server.
  if (JSON_ERROR_PREFIX_RE.test(trimmed)) {
    return { isJsonError: true, text: trimmed.replace(JSON_ERROR_PREFIX_RE, "") };
  }

  return { isJsonError: false, text: trimmed };
}

function stripInternalRetrySuffix(error: string): string {
  return error.trim().replace(INTERNAL_RETRY_SUFFIX_RE, "").trim();
}

export function parseConsecutiveInternalRetries(error: string | null): number {
  if (error === null) return 0;

  const trimmed = error.trim();

  if (INTERNAL_RETRY_CAP_EXCEEDED_RE.test(trimmed)) return MAX_CONSECUTIVE_INTERNAL_RETRIES;

  const match = INTERNAL_RETRY_SUFFIX_RE.exec(trimmed);

  if (!match?.[1]) return 0;

  const parsed = Number(match[1]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function formatInternalRetryError(error: string, retryCount: number): string {
  const clean = stripInternalRetrySuffix(error);
  const clamped = Math.max(1, Math.min(MAX_CONSECUTIVE_INTERNAL_RETRIES, Math.floor(retryCount)));
  const suffix = ` [internal retry ${clamped}/${MAX_CONSECUTIVE_INTERNAL_RETRIES}]`;
  const maxBaseLength = Math.max(0, 1000 - suffix.length);

  return `${clean.slice(0, maxBaseLength)}${suffix}`;
}

export function formatInternalRetryCapExceededError(error: string): string {
  const clean = stripInternalRetrySuffix(error).replace(INTERNAL_RETRY_CAP_EXCEEDED_RE, "").trim();

  return `Internal retry cap (${MAX_CONSECUTIVE_INTERNAL_RETRIES}) exceeded: ${clean}`.slice(
    0,
    1000,
  );
}

export function internalRetryDelayMs(retryCount: number): number {
  const idx = Math.max(
    0,
    Math.min(INTERNAL_RETRY_BACKOFF_MS.length - 1, Math.floor(retryCount) - 1),
  );

  return INTERNAL_RETRY_BACKOFF_MS[idx] ?? INTERNAL_RETRY_DELAY_MS;
}

function classifyErrorText(
  text: string,
): Exclude<IngestionFailureClass, { readonly kind: "checkpoint" }> {
  if (INTERNAL_RETRY_CAP_EXCEEDED_RE.test(text)) return { kind: "external" };

  if (NON_RETRYABLE_SQL_RE.test(text)) return { kind: "external" };

  const textWithoutNegatedRefusal = text.replace(NEGATED_REFUSAL_RE, "");

  if (REFUSAL_HTTP_403_OR_429_RE.test(textWithoutNegatedRefusal)) {
    return { kind: "external_refusal" };
  }

  if (CHUNK_DEADLINE_RE.test(text)) return { kind: "internal", reason: "chunk_deadline" };

  if (INTERNAL_RUNNER_RE.test(text)) return { kind: "internal", reason: "runner" };

  if (INTERNAL_STORAGE_RE.test(text)) return { kind: "internal", reason: "storage" };

  if (INTERNAL_DATABASE_RE.test(text)) return { kind: "internal", reason: "database" };

  return { kind: "external" };
}

/**
 * Classifies an ingestion stop error into:
 * - `checkpoint`: normal checkpoint resume or explicit supplier cooldown pause
 * - `internal`: our own infra/runtime failure (chunk deadline, container/HTTP
 *   Worker error, R2 storage error, retryable Postgres/SQL/Hyperdrive DB error),
 *   which resumes within minutes (with progressive backoff up to
 *   `MAX_CONSECUTIVE_INTERNAL_RETRIES`) and does not count toward external
 *   failure alerts
 * - `external_refusal`: upstream HTTP 403/429 refusal, which spaces retries
 *   longer than the 2-hour external backoff
 * - `external`: all other non-our failures (upstream 5xx, parse/validation
 *   mismatch, non-retryable SQL errors, exceeded internal retry cap, etc.),
 *   spaced at least 2 hours apart
 */
export function classifyIngestionFailure(error: string | null): IngestionFailureClass {
  if (error === null) return { kind: "external" };

  const trimmed = error.trim();

  if (trimmed.length === 0) return { kind: "external" };

  if (INTERNAL_RETRY_CAP_EXCEEDED_RE.test(trimmed)) return { kind: "external" };

  const stripped = stripInternalRetrySuffix(trimmed);

  if (isCheckpointResumeError(stripped)) return { kind: "checkpoint" };

  const envelope = RUNNER_HTTP_ENVELOPE_RE.exec(stripped);

  if (envelope) {
    const status = Number(envelope[1]);
    const body = (envelope[2] ?? "").trim();

    if (status === 502 || status === 503 || status === 504) {
      return { kind: "internal", reason: "runner" };
    }

    if (status === 403 || status === 429) {
      return { kind: "external_refusal" };
    }

    const unwrapped = unwrapJsonErrorEnvelope(body);

    if (status === 500 && !unwrapped.isJsonError) {
      return { kind: "internal", reason: "runner" };
    }

    return classifyErrorText(unwrapped.text);
  }

  return classifyErrorText(stripped);
}

export function isInternalIngestionError(error: string | null): boolean {
  return classifyIngestionFailure(error).kind === "internal";
}

export function isExternalRefusalError(error: string | null): boolean {
  return classifyIngestionFailure(error).kind === "external_refusal";
}

export function countsAsExternalFailure(error: string | null): boolean {
  const kind = classifyIngestionFailure(error).kind;

  return kind === "external" || kind === "external_refusal";
}

export function refusalRetryDelayMs(failedAttempts: number): number {
  const exponent = Math.max(0, Math.min(2, Math.floor(failedAttempts) - 1));

  return Math.min(REFUSAL_RETRY_MAX_DELAY_MS, REFUSAL_RETRY_BASE_DELAY_MS * 2 ** exponent);
}

function hasUnresolvedGroupRefusal(
  group: string,
  days: readonly IngestionSourceDay[] | undefined,
): boolean {
  if (days === undefined) return false;

  return days.some(
    (day) =>
      !day.published &&
      !day.validationRejected &&
      sharedOriginGroup(day.source) === group &&
      day.lastError !== null &&
      (isRateLimitCooldownError(day.lastError) || isExternalRefusalError(day.lastError)),
  );
}

export function sharedOriginConcurrencyLimit(
  group: string,
  days?: readonly IngestionSourceDay[] | undefined,
): number {
  const configured = SHARED_ORIGIN_CONCURRENCY_BY_GROUP.get(group) ?? 1;

  if (configured <= 1) return configured;

  return hasUnresolvedGroupRefusal(group, days) ? 1 : configured;
}

export type CheckpointCooldownKind = "refusal" | "transient";

const CHECKPOINT_COOLDOWN_RE =
  /^Pass cooldown saved; checkpoint resumes after (\d+) ms(?: \((?:(transient)|container unavailable (\d+)\/(\d+)|storage unavailable (\d+)\/(\d+)|hard deadline (\d+)\/(\d+)|(expired lifetime restart))\))?\.$/;

export const EXPIRED_LIFETIME_RESTART_ERROR = `Pass cooldown saved; checkpoint resumes after ${CHECKPOINT_RESUME_DELAY_MS} ms (expired lifetime restart).`;

export function formatCheckpointCooldownError(
  retryAfterMs: number,
  kind: CheckpointCooldownKind = "refusal",
): string {
  const ms = Math.max(1, Math.ceil(retryAfterMs));

  return kind === "transient"
    ? `Pass cooldown saved; checkpoint resumes after ${ms} ms (transient).`
    : `Pass cooldown saved; checkpoint resumes after ${ms} ms.`;
}

export function formatContainerUnavailableCooldownError(
  deferral: number,
  retryAfterMs = CONTAINER_UNAVAILABLE_COOLDOWN_MS,
): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms (container unavailable ${Math.max(1, Math.floor(deferral))}/${MAX_CONTAINER_UNAVAILABLE_DEFERRALS}).`;
}

export function parseContainerUnavailableDeferrals(error: string | null): number {
  if (!error) return 0;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match?.[3]) return 0;
  const parsed = Number(match[3]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function formatStorageUnavailableCooldownError(
  deferral: number,
  retryAfterMs = STORAGE_UNAVAILABLE_COOLDOWN_MS,
): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms (storage unavailable ${Math.max(1, Math.floor(deferral))}/${MAX_STORAGE_UNAVAILABLE_DEFERRALS}).`;
}

export function parseStorageUnavailableDeferrals(error: string | null): number {
  if (!error) return 0;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match?.[5]) return 0;
  const parsed = Number(match[5]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function formatHardDeadlineResumeError(
  resumeCount: number,
  retryAfterMs = CHECKPOINT_RESUME_DELAY_MS,
): string {
  return `Pass cooldown saved; checkpoint resumes after ${Math.max(1, Math.ceil(retryAfterMs))} ms (hard deadline ${Math.max(1, Math.floor(resumeCount))}/${MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES}).`;
}

function parseHardDeadlineResumes(error: string | null): number {
  if (!error) return 0;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match?.[7]) return 0;
  const parsed = Number(match[7]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function isHardDeadlineResumeError(error: string | null): boolean {
  return parseHardDeadlineResumes(error) > 0;
}

function isStorageUnavailableCooldownError(error: string | null): boolean {
  return parseStorageUnavailableDeferrals(error) > 0;
}

function isContainerUnavailableCooldownError(error: string | null): boolean {
  return parseContainerUnavailableDeferrals(error) > 0;
}

export function isTransientCooldownError(error: string | null): boolean {
  if (!error) return false;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  return match?.[2] === "transient";
}

export function parseCheckpointCooldownMs(error: string | null): number | null {
  if (!error) return null;
  const match = CHECKPOINT_COOLDOWN_RE.exec(error);

  if (!match) return null;
  const parsed = Number(match[1]);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function isRateLimitCooldownError(error: string | null): boolean {
  return (
    parseCheckpointCooldownMs(error) !== null &&
    error !== EXPIRED_LIFETIME_RESTART_ERROR &&
    !isContainerUnavailableCooldownError(error) &&
    !isStorageUnavailableCooldownError(error) &&
    !isHardDeadlineResumeError(error) &&
    !isTransientCooldownError(error)
  );
}

export function hasSavedCheckpointError(error: string | null): boolean {
  return (
    error === CHECKPOINT_RESUME_ERROR ||
    isRateLimitCooldownError(error) ||
    isTransientCooldownError(error) ||
    isStorageUnavailableCooldownError(error) ||
    isHardDeadlineResumeError(error)
  );
}

export function isStaleInFlight(day: IngestionSourceDay, nowMs: number): boolean {
  return (
    day.lastStartedAt !== null &&
    day.lastCompletedAt === null &&
    day.lastError === null &&
    day.attempts < MAX_CHECKPOINT_ATTEMPTS_PER_DAY &&
    nowMs - day.lastStartedAt >= STALE_IN_FLIGHT_TAKEOVER_MS
  );
}

/**
 * Sources with an active, non-stale in-flight attempt (`last_completed_at IS NULL`,
 * `last_error IS NULL`, and younger than `STALE_IN_FLIGHT_TAKEOVER_MS`).
 * Excludes completed rows, explicit supplier holdOpen cooldowns (`last_error IS NOT NULL`),
 * and dead/orphaned attempts past the takeover window.
 */
export function activeInFlightSources(
  days: readonly IngestionSourceDay[],
  nowMs: number,
): readonly IngestionSource[] {
  const active: IngestionSource[] = [];

  for (const day of days) {
    if (
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      day.lastError === null &&
      nowMs - day.lastStartedAt < STALE_IN_FLIGHT_TAKEOVER_MS
    ) {
      active.push(day.source);
    }
  }

  return active;
}

export function isCheckpointResumeError(error: string | null): boolean {
  return error === CHECKPOINT_RESUME_ERROR || parseCheckpointCooldownMs(error) !== null;
}

function isCheckpointResume(day: IngestionSourceDay): boolean {
  return isCheckpointResumeError(day.lastError);
}

function failedAttemptsOf(day: IngestionSourceDay): number {
  if (day.failedAttempts !== undefined) return day.failedAttempts;

  return isCheckpointResume(day) || isInternalIngestionError(day.lastError) ? 0 : day.attempts;
}

function isExhausted(day: IngestionSourceDay): boolean {
  return day.attempts >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY;
}

function sharedGroupCooldownCounts(
  days: readonly IngestionSourceDay[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();

  for (const day of days) {
    if (
      day.published ||
      day.validationRejected ||
      isExhausted(day) ||
      !isRateLimitCooldownError(day.lastError)
    )
      continue;
    const group = sharedOriginGroup(day.source);

    if (group !== null) counts.set(group, (counts.get(group) ?? 0) + 1);
  }

  return counts;
}

export function retryDelayMsForDay(day: IngestionSourceDay, groupCooldownCount = 1): number {
  const cooldownMs = parseCheckpointCooldownMs(day.lastError);

  if (cooldownMs !== null) {
    const explicitMs = Math.min(
      MAX_EXPLICIT_SUPPLIER_COOLDOWN_MS,
      Math.max(CHECKPOINT_RESUME_DELAY_MS, cooldownMs),
    );

    const effectiveGroupCount = isRateLimitCooldownError(day.lastError) ? groupCooldownCount : 1;
    const multiplier = effectiveGroupCount > 1 ? 2 ** Math.min(3, effectiveGroupCount - 1) : 1;

    return Math.max(explicitMs, Math.min(MAX_CHECKPOINT_COOLDOWN_MS, explicitMs * multiplier));
  }

  if (day.lastError === CHECKPOINT_RESUME_ERROR) return CHECKPOINT_RESUME_DELAY_MS;

  const classification = classifyIngestionFailure(day.lastError);

  switch (classification.kind) {
    case "checkpoint":
      return CHECKPOINT_RESUME_DELAY_MS;
    case "internal":
      return internalRetryDelayMs(parseConsecutiveInternalRetries(day.lastError));
    case "external_refusal":
      return refusalRetryDelayMs(failedAttemptsOf(day));
    case "external":
      return RETRY_DELAY_MS;
  }
}

function retryAt(day: IngestionSourceDay, groupCooldownCount = 1): number {
  return (
    Math.max(day.lastStartedAt ?? 0, day.lastCompletedAt ?? 0) +
    retryDelayMsForDay(day, groupCooldownCount)
  );
}

function isSharedOriginGroupInCooldown(
  group: string,
  days: readonly IngestionSourceDay[],
  nowMs: number,
): boolean {
  const cooldownCounts = sharedGroupCooldownCounts(days);
  const groupCount = cooldownCounts.get(group) ?? 1;

  return days.some(
    (day) =>
      !day.published &&
      !day.validationRejected &&
      !isExhausted(day) &&
      sharedOriginGroup(day.source) === group &&
      day.lastCompletedAt !== null &&
      isRateLimitCooldownError(day.lastError) &&
      nowMs < retryAt(day, groupCount),
  );
}

/**
 * Atomic claim-time guard evaluated inside `recordAttemptStart` under a
 * per-group Postgres advisory lock so overlapping ticks or concurrent lanes
 * cannot exceed `sharedOriginConcurrencyLimit(group, days)` (including the
 * `urg:aws` 2 -> 1 fallback on unresolved 403/429 refusals and active group
 * refusal cooldowns), while stale in-flight peer rows (`>= IN_FLIGHT_CONFLICT_WINDOW_MS`)
 * never permanently block the group.
 */
export function canClaimSharedOriginGroup(params: {
  readonly source: IngestionSource;
  readonly days: readonly IngestionSourceDay[];
  readonly nowMs: number;
}): boolean {
  const group = sharedOriginGroup(params.source);

  if (group === null) return true;

  if (isSharedOriginGroupInCooldown(group, params.days, params.nowMs)) return false;

  const limit = sharedOriginConcurrencyLimit(group, params.days);
  let activePeers = 0;

  for (const day of params.days) {
    if (day.source === params.source || day.validationRejected) continue;

    if (sharedOriginGroup(day.source) !== group) continue;

    if (
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      params.nowMs - day.lastStartedAt < IN_FLIGHT_CONFLICT_WINDOW_MS
    ) {
      activePeers += 1;
    }
  }

  return activePeers < limit;
}

const waveSources: readonly IngestionSource[] = activeIngestionSources;

/**
 * Parses the `INGESTION_ENABLED_SOURCES` wave configuration:
 * - `"*"` or `"all"` enables all sources owned by the general scheduler.
 * - A comma-separated list enables only those validated source IDs (for zero-double-crawl wave handoff).
 * - Empty or unset enables nothing (safe default until enrolled).
 */
export function parseEnabledSources(raw: string | undefined): readonly IngestionSource[] {
  const trimmed = raw?.trim();

  if (!trimmed) return [];

  if (trimmed === "*" || trimmed.toLowerCase() === "all") return waveSources;

  const seen = new Set<IngestionSource>();
  const out: IngestionSource[] = [];

  for (const part of trimmed.split(",")) {
    const candidate = waveSources.find((source) => source === part.trim());

    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }

  return out;
}

export function selectPassSources(
  enabled: readonly IngestionSource[],
  requested?: readonly IngestionSource[],
): readonly IngestionSource[] | null {
  if (!requested) return enabled;

  if (requested.some((source) => !enabled.includes(source))) return null;

  return [...new Set(requested)];
}

export function dueSources(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
  readonly nowMs: number;
  readonly lastPublishedAt?: ReadonlyMap<IngestionSource, number> | undefined;
  readonly resumableSources?: ReadonlySet<IngestionSource> | undefined;
  readonly largeSources?: ReadonlySet<IngestionSource> | undefined;
  readonly republish?: boolean | undefined;
  readonly requirePublished?: boolean | undefined;
}): readonly IngestionSource[] {
  const bySource = new Map(params.days.map((day) => [day.source, day]));
  const cooldownCounts = sharedGroupCooldownCounts(params.days);
  const inFlightCountsByGroup = new Map<string, number>();
  const cooldownBlockedGroups = new Set<string>();

  for (const day of params.days) {
    if (day.validationRejected) continue;
    const group = sharedOriginGroup(day.source);

    if (group === null) continue;

    const inFlight =
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      params.nowMs - day.lastStartedAt < IN_FLIGHT_CONFLICT_WINDOW_MS;

    const inCooldown =
      !day.published &&
      day.lastCompletedAt !== null &&
      !isExhausted(day) &&
      isRateLimitCooldownError(day.lastError) &&
      params.nowMs < retryAt(day, cooldownCounts.get(group) ?? 1);

    if (inFlight) inFlightCountsByGroup.set(group, (inFlightCountsByGroup.get(group) ?? 0) + 1);

    if (inCooldown) cooldownBlockedGroups.add(group);
  }

  const stalenessMsOf = (source: IngestionSource): number => {
    if (params.lastPublishedAt === undefined) return 0;
    const publishedAt = params.lastPublishedAt.get(source);

    return publishedAt === undefined ? Number.NEGATIVE_INFINITY : publishedAt;
  };

  const isStale = (source: IngestionSource): boolean => {
    if (params.lastPublishedAt === undefined) return false;
    const publishedAt = params.lastPublishedAt.get(source);

    return publishedAt === undefined || params.nowMs - publishedAt > STALE_AFTER_MS;
  };

  const hasSavedProgress = (
    source: IngestionSource,
    day: IngestionSourceDay | undefined,
  ): boolean => {
    if (day !== undefined && isStaleInFlight(day, params.nowMs)) return true;

    if (
      day?.lastError === CHECKPOINT_RESUME_ERROR ||
      isStorageUnavailableCooldownError(day?.lastError ?? null) ||
      isHardDeadlineResumeError(day?.lastError ?? null)
    )
      return true;

    return day === undefined && (params.resumableSources?.has(source) ?? false);
  };

  const isStarvedEarlyCooldown = (day: IngestionSourceDay | undefined): boolean => {
    if (
      !day ||
      (!isRateLimitCooldownError(day.lastError) && !isTransientCooldownError(day.lastError))
    )
      return false;

    if (day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS) return false;

    const group = sharedOriginGroup(day.source);

    const groupCount =
      group !== null && isRateLimitCooldownError(day.lastError)
        ? (cooldownCounts.get(group) ?? 1)
        : 1;

    if (groupCount > 1) return false;

    return params.nowMs - retryAt(day, groupCount) >= RETRY_DELAY_MS;
  };

  const isEarlyNonStormLargeCooldown = (
    source: IngestionSource,
    day: IngestionSourceDay | undefined,
  ): boolean => {
    if (!day || !params.largeSources?.has(source) || !isRateLimitCooldownError(day.lastError))
      return false;

    if (day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS) return false;

    const group = sharedOriginGroup(day.source);
    const groupCount = group !== null ? (cooldownCounts.get(group) ?? 1) : 1;

    return groupCount <= 1;
  };

  const isRepeatedInternalOrDeferralRetry = (day: IngestionSourceDay | undefined): boolean =>
    day !== undefined &&
    ((isInternalIngestionError(day.lastError) &&
      (parseConsecutiveInternalRetries(day.lastError) >= INTERNAL_RETRY_DEMOTION_THRESHOLD ||
        day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS)) ||
      parseStorageUnavailableDeferrals(day.lastError) >= INTERNAL_RETRY_DEMOTION_THRESHOLD ||
      parseContainerUnavailableDeferrals(day.lastError) >= INTERNAL_RETRY_DEMOTION_THRESHOLD ||
      ((isStorageUnavailableCooldownError(day.lastError) ||
        isContainerUnavailableCooldownError(day.lastError)) &&
        day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS));

  // Freshness-first priority tiers:
  // 0: Stale (>36h / never published) with active saved progress (soft-deadline,
  //    resumable carryover, transient timeout/5xx cooldown, or first internal/storage retry)
  // 1: Stale cold untouched (or first chunk-1 container-unavailable deferral)
  // 2: Stale spaced external failure retry (after >=2h backoff, or longer for 403/429)
  // 3: Stale early refusal cooldown (< MARATHON_CHECKPOINT_ATTEMPTS) once full refusal backoff elapses
  // 4: Fresh (<=36h) active saved progress (< MARATHON_CHECKPOINT_ATTEMPTS), including
  //    elapsed transient cooldowns, first internal/storage retry, and early single-peer large cooldowns
  // 5: Fresh cold untouched (or first chunk-1 container-unavailable deferral)
  // 6: Fresh spaced external failure retry
  // 7: Fresh starved early non-storm cooldown (single-peer, waited >= RETRY_DELAY_MS past retryAt)
  // 8: Marathon soft-deadline / transient checkpoints (>= MARATHON_CHECKPOINT_ATTEMPTS)
  //    and repeated zero-progress internal retries or storage/container deferrals
  //    (>= INTERNAL_RETRY_DEMOTION_THRESHOLD), demoted below untouched and healthy
  //    sources so hanging large sources never starve slots
  // 9: Rate-limited refusal cooldown loops (including stale chronic refusal loops, multi-peer
  //    refusal storms, and non-large fresh refusal cooldowns)
  const priorityOf = (source: IngestionSource, day: IngestionSourceDay | undefined): number => {
    if (isRepeatedInternalOrDeferralRetry(day)) return 8;

    if (isStale(source)) {
      if (
        hasSavedProgress(source, day) ||
        (day &&
          (isTransientCooldownError(day.lastError) || isInternalIngestionError(day.lastError)))
      )
        return 0;

      if (day && isRateLimitCooldownError(day.lastError)) {
        return day.attempts < MARATHON_CHECKPOINT_ATTEMPTS ? 3 : 9;
      }

      if (!day || isContainerUnavailableCooldownError(day.lastError)) return 1;

      return 2;
    }

    if (
      day &&
      (isTransientCooldownError(day.lastError) || isInternalIngestionError(day.lastError))
    ) {
      return day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS ? 8 : 4;
    }

    if (isEarlyNonStormLargeCooldown(source, day)) {
      return 4;
    }

    if (day && isRateLimitCooldownError(day.lastError)) {
      return isStarvedEarlyCooldown(day) ? 7 : 9;
    }

    if (hasSavedProgress(source, day)) {
      if (day !== undefined && day.attempts >= MARATHON_CHECKPOINT_ATTEMPTS) return 8;

      return 4;
    }

    if (!day || isContainerUnavailableCooldownError(day.lastError)) return 5;

    return 6;
  };

  return params.enabledSources
    .filter((source) => {
      if (params.pausedSources.has(source)) return false;
      const group = sharedOriginGroup(source);

      if (group !== null) {
        if (cooldownBlockedGroups.has(group)) return false;

        if (
          (inFlightCountsByGroup.get(group) ?? 0) >=
          sharedOriginConcurrencyLimit(group, params.days)
        )
          return false;
      }

      const day = bySource.get(source);

      if (params.requirePublished) {
        if (!day || !day.published || isExhausted(day)) return false;

        return day.lastCompletedAt !== null || isStaleInFlight(day, params.nowMs);
      }

      if (!day) return true;

      if (params.republish) {
        if (isExhausted(day)) return false;

        return day.lastCompletedAt !== null || isStaleInFlight(day, params.nowMs);
      }

      if (day.published || day.validationRejected) return false;

      if (isStaleInFlight(day, params.nowMs)) return true;

      if (isExhausted(day)) return false;

      const groupCount = group !== null ? (cooldownCounts.get(group) ?? 1) : 1;

      return day.lastCompletedAt !== null && params.nowMs >= retryAt(day, groupCount);
    })
    .sort((left, right) => {
      const leftDay = bySource.get(left);
      const rightDay = bySource.get(right);
      const leftPrio = priorityOf(left, leftDay);
      const prioDiff = leftPrio - priorityOf(right, rightDay);

      if (prioDiff !== 0) return prioDiff;

      if (leftPrio === 3 || leftPrio === 7 || leftPrio === 9) {
        const staleBucketDiff = (isStale(left) ? 0 : 1) - (isStale(right) ? 0 : 1);

        if (staleBucketDiff !== 0) return staleBucketDiff;

        const completedDiff = (leftDay?.lastCompletedAt ?? 0) - (rightDay?.lastCompletedAt ?? 0);

        if (completedDiff !== 0) return completedDiff;

        return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
      }

      if (leftPrio === 8) {
        const completedDiff = (leftDay?.lastCompletedAt ?? 0) - (rightDay?.lastCompletedAt ?? 0);

        if (completedDiff !== 0) return completedDiff;

        return (rightDay?.attempts ?? 0) - (leftDay?.attempts ?? 0);
      }

      if (leftPrio === 2 || leftPrio === 6) {
        if (leftDay && rightDay) {
          const failedDiff = failedAttemptsOf(leftDay) - failedAttemptsOf(rightDay);

          if (failedDiff !== 0) return failedDiff;
        }

        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
      }

      if (leftPrio === 0) {
        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        const attemptDiff = (rightDay?.attempts ?? 0) - (leftDay?.attempts ?? 0);

        if (attemptDiff !== 0) return attemptDiff;

        return (rightDay?.lastStartedAt ?? 0) - (leftDay?.lastStartedAt ?? 0);
      }

      if (leftPrio === 4) {
        const attemptDiff = (rightDay?.attempts ?? 0) - (leftDay?.attempts ?? 0);

        if (attemptDiff !== 0) return attemptDiff;

        const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

        if (staleDiff !== 0) return staleDiff;

        return (rightDay?.lastStartedAt ?? 0) - (leftDay?.lastStartedAt ?? 0);
      }

      const staleDiff = stalenessMsOf(left) - stalenessMsOf(right);

      if (staleDiff !== 0) return staleDiff;

      return (leftDay?.attempts ?? 0) - (rightDay?.attempts ?? 0);
    });
}

const LARGE_SLOT_RUN_ID_RE = /(?:^|-)(pool-large-[1-9]\d*)$/u;

function largeContainerSlotName(slotIndex: number): string {
  return `pool-large-${slotIndex + 1}`;
}

function activeLargeSourceRows(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly nowMs: number;
}): readonly IngestionSourceDay[] {
  return params.days.filter(
    (day) =>
      !day.validationRejected &&
      params.largeSources.has(day.source) &&
      day.lastStartedAt !== null &&
      day.lastCompletedAt === null &&
      params.nowMs - day.lastStartedAt < LARGE_IN_FLIGHT_WINDOW_MS,
  );
}

/**
 * Active large sources currently running within `LARGE_IN_FLIGHT_WINDOW_MS`.
 * With R2 streamed vehicle parts (`version: 2`), up to
 * `MAX_CONCURRENT_LARGE_SOURCES` large sources may run concurrently alongside
 * small lanes across overlapping 5m cron ticks.
 */
export function activeLargeSources(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly nowMs: number;
}): readonly IngestionSource[] {
  return activeLargeSourceRows(params).map((day) => day.source);
}

/**
 * Returns the dedicated `pool-large-N` container slot names currently occupied
 * by in-flight large sources so overlapping cron ticks assign newly admitted
 * large sources to free slots.
 */
export function activeLargeSlotNames(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly nowMs: number;
  readonly maxConcurrentLargeSources?: number | undefined;
}): ReadonlySet<string> {
  const maxLarge = Math.max(
    1,
    Math.floor(params.maxConcurrentLargeSources ?? MAX_CONCURRENT_LARGE_SOURCES),
  );

  const rows = activeLargeSourceRows(params);
  const busy = new Set<string>();
  let untaggedCount = 0;

  for (const row of rows) {
    const match = row.lastRunId ? LARGE_SLOT_RUN_ID_RE.exec(row.lastRunId) : null;

    if (match?.[1]) busy.add(match[1]);
    else untaggedCount += 1;
  }

  for (let index = 0; index < maxLarge && untaggedCount > 0; index += 1) {
    const slot = largeContainerSlotName(index);

    if (!busy.has(slot)) {
      busy.add(slot);
      untaggedCount -= 1;
    }
  }

  return busy;
}

/**
 * Returns the dedicated `pool-large-N` container slot names not currently
 * occupied by an active in-flight large source.
 */
export function freeLargeSlotNames(params: {
  readonly busyLargeSlots: ReadonlySet<string>;
  readonly maxConcurrentLargeSources?: number | undefined;
}): readonly string[] {
  const maxLarge = Math.max(
    0,
    Math.floor(params.maxConcurrentLargeSources ?? MAX_CONCURRENT_LARGE_SOURCES),
  );

  const free: string[] = [];

  for (let index = 0; index < maxLarge; index += 1) {
    const slot = largeContainerSlotName(index);

    if (!params.busyLargeSlots.has(slot)) free.push(slot);
  }

  return free;
}

function isDueMarathonCheckpoint(
  day: IngestionSourceDay | undefined,
  nowMs: number | undefined,
): boolean {
  if (day === undefined || day.attempts < MARATHON_CHECKPOINT_ATTEMPTS) return false;

  return (
    day.lastError === CHECKPOINT_RESUME_ERROR ||
    isStorageUnavailableCooldownError(day.lastError) ||
    isHardDeadlineResumeError(day.lastError) ||
    isTransientCooldownError(day.lastError) ||
    (nowMs !== undefined && isStaleInFlight(day, nowMs))
  );
}

export function selectPassBatch(params: {
  readonly due: readonly IngestionSource[];
  readonly maxSources?: number | undefined;
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly maxConcurrentLargeSources?: number | undefined;
  readonly explicitRequest?: boolean | undefined;
  readonly activeLargeCount?: number | undefined;
  readonly days?: readonly IngestionSourceDay[] | undefined;
  readonly nowMs?: number | undefined;
}): readonly IngestionSource[] {
  const maxTotal =
    params.maxSources === undefined
      ? params.due.length
      : Math.max(0, Math.floor(params.maxSources));

  if (maxTotal === 0 || params.due.length === 0) return [];

  const maxLarge = Math.max(
    0,
    Math.floor(params.maxConcurrentLargeSources ?? MAX_CONCURRENT_LARGE_SOURCES),
  );

  const activeRows =
    params.days !== undefined && params.nowMs !== undefined
      ? activeLargeSourceRows({
          days: params.days,
          largeSources: params.largeSources,
          nowMs: params.nowMs,
        })
      : [];

  const activeLarge =
    params.activeLargeCount !== undefined
      ? Math.max(0, Math.floor(params.activeLargeCount))
      : activeRows.length;

  const largeSlotsRemaining = Math.max(0, maxLarge - activeLarge);

  if (params.explicitRequest) {
    const chosen: IngestionSource[] = [];
    let selectedLarge = 0;

    for (const source of params.due) {
      if (chosen.length >= maxTotal) break;

      if (params.largeSources.has(source)) {
        if (selectedLarge >= largeSlotsRemaining) continue;
        selectedLarge += 1;
      }

      chosen.push(source);
    }

    return chosen;
  }

  const groupCounts = new Map<string, number>();

  if (params.days !== undefined && params.nowMs !== undefined) {
    for (const day of params.days) {
      if (day.validationRejected) continue;

      if (
        day.lastStartedAt === null ||
        day.lastCompletedAt !== null ||
        params.nowMs - day.lastStartedAt >= IN_FLIGHT_CONFLICT_WINDOW_MS
      ) {
        continue;
      }

      const group = sharedOriginGroup(day.source);

      if (group !== null) groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
    }
  }

  const canAdmitGroup = (source: IngestionSource): boolean => {
    const group = sharedOriginGroup(source);

    if (group === null) return true;

    return (groupCounts.get(group) ?? 0) < sharedOriginConcurrencyLimit(group, params.days);
  };

  const claimGroup = (source: IngestionSource): void => {
    const group = sharedOriginGroup(source);

    if (group !== null) groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
  };

  // Reserve up to `largeSlotsRemaining` slots out of `maxTotal` (when `maxTotal`
  // exceeds `largeSlotsRemaining`) so large sources start immediately at 04:00Z
  // alongside small lanes even when dozens of fresh small sources sit ahead of
  // them in `due`. Both large and non-large sources share per-group concurrency
  // limits (`urg:aws` = 2, all other shared groups = 1).
  //
  // With `maxLarge >= 2`, reserve 1 large slot for a waiting marathon saved-checkpoint
  // large source (>= MARATHON_CHECKPOINT_ATTEMPTS) whenever none is already running,
  // so untouched/early large sources use at most `maxLarge - 1` slots while a marathon
  // checkpoint is waiting instead of starving deep checkpoints behind untouched sources.
  // When no marathon checkpoint is due (or claimable), untouched/early large sources
  // still use all `maxLarge` slots; when no untouched/early large source is due,
  // marathon checkpoints still use all `maxLarge` slots.
  const nonLargeReservedCap =
    maxTotal > largeSlotsRemaining ? maxTotal - largeSlotsRemaining : maxTotal;

  const chosen = new Set<IngestionSource>();
  let selectedLarge = 0;
  let selectedNonLarge = 0;

  const activeMarathonLarge = activeRows.filter(
    (day) => day.attempts > MARATHON_CHECKPOINT_ATTEMPTS,
  ).length;

  const activeNonMarathonLarge = Math.max(0, activeLarge - activeMarathonLarge);
  const nonMarathonLimitWhenMarathonWaiting = Math.max(0, maxLarge - 1);

  const nonMarathonHeadroom = Math.max(
    0,
    nonMarathonLimitWhenMarathonWaiting - activeNonMarathonLarge,
  );

  const slotsAvailableThisTick = Math.min(largeSlotsRemaining, maxTotal);

  const neededMarathonSlots =
    params.days !== undefined &&
    maxLarge >= 2 &&
    activeMarathonLarge === 0 &&
    slotsAvailableThisTick > nonMarathonHeadroom
      ? slotsAvailableThisTick - nonMarathonHeadroom
      : 0;

  if (neededMarathonSlots > 0 && params.days !== undefined) {
    const dayBySource = new Map(params.days.map((day) => [day.source, day]));

    for (const source of params.due) {
      if (selectedLarge >= neededMarathonSlots || chosen.size >= maxTotal) break;

      if (!params.largeSources.has(source)) continue;

      if (!isDueMarathonCheckpoint(dayBySource.get(source), params.nowMs)) continue;

      if (!canAdmitGroup(source)) continue;

      chosen.add(source);
      claimGroup(source);
      selectedLarge += 1;
    }
  }

  for (const source of params.due) {
    if (chosen.size >= maxTotal) break;

    if (chosen.has(source)) continue;

    const isLarge = params.largeSources.has(source);

    if (isLarge) {
      if (selectedLarge >= largeSlotsRemaining) continue;
    } else if (selectedNonLarge >= nonLargeReservedCap) {
      continue;
    }

    if (!canAdmitGroup(source)) continue;

    chosen.add(source);
    claimGroup(source);

    if (isLarge) selectedLarge += 1;
    else selectedNonLarge += 1;
  }

  if (chosen.size < maxTotal) {
    for (const source of params.due) {
      if (chosen.size >= maxTotal) break;

      if (chosen.has(source) || params.largeSources.has(source)) continue;

      if (!canAdmitGroup(source)) continue;

      chosen.add(source);
      claimGroup(source);
    }
  }

  return params.due.filter((source) => chosen.has(source));
}

/**
 * Partition a pass batch across execution lanes while keeping sources that
 * share an upstream origin backend within `sharedOriginConcurrencyLimit(group)`
 * distinct lanes (default `1`, `2` for `urg:aws`) so concurrent lanes never
 * exceed a shared backend's allowed concurrency.
 */
export function partitionPassLanes(
  batch: readonly IngestionSource[],
  concurrency: number,
  reservedLanesByGroup?: ReadonlyMap<string, number>,
  days?: readonly IngestionSourceDay[] | undefined,
): readonly (readonly IngestionSource[])[] {
  const laneCount = Math.max(1, Math.floor(concurrency));
  const lanes: IngestionSource[][] = Array.from({ length: laneCount }, () => []);
  const groupLanes = new Map<string, number[]>();

  for (const source of batch) {
    const group = sharedOriginGroup(source);
    let targetLane: number | undefined;

    if (group !== null) {
      const reserved = reservedLanesByGroup?.get(group) ?? 0;
      const groupLimit = Math.max(1, sharedOriginConcurrencyLimit(group, days) - reserved);
      const maxDistinctLanes = Math.min(groupLimit, laneCount);
      const assigned = groupLanes.get(group) ?? [];

      if (assigned.length < maxDistinctLanes) {
        const assignedSet = new Set(assigned);

        for (let index = 0; index < lanes.length; index += 1) {
          if (assignedSet.has(index)) continue;

          if (
            targetLane === undefined ||
            (lanes[index]?.length ?? 0) < (lanes[targetLane]?.length ?? 0)
          ) {
            targetLane = index;
          }
        }

        if (targetLane !== undefined) {
          assigned.push(targetLane);
          groupLanes.set(group, assigned);
        }
      } else {
        for (const index of assigned) {
          if (
            targetLane === undefined ||
            (lanes[index]?.length ?? 0) < (lanes[targetLane]?.length ?? 0)
          ) {
            targetLane = index;
          }
        }
      }
    }

    if (targetLane === undefined) {
      targetLane = 0;

      for (let index = 1; index < lanes.length; index += 1) {
        if ((lanes[index]?.length ?? 0) < (lanes[targetLane]?.length ?? 0)) targetLane = index;
      }
    }

    lanes[targetLane]?.push(source);
  }

  return lanes;
}

/**
 * Partition a pass batch into dedicated large lanes (`pool-large-1`..`pool-large-k`
 * for large container sources, `http-large-1`..`http-large-k` for large HTTP
 * sources), bounded small container lanes (`pool-0`..`pool-n`), and pure-HTTP
 * Worker lanes (`http-0`..`http-m`) while respecting per-group shared-origin
 * concurrency limits across all lanes.
 */
export interface PassExecutionLane {
  readonly kind: "container" | "http";
  readonly slotName: string;
  readonly sources: readonly IngestionSource[];
}

export function partitionPassExecutions(params: {
  readonly batch: readonly IngestionSource[];
  readonly isHttpSource: (source: IngestionSource) => boolean;
  readonly largeSources: ReadonlySet<IngestionSource>;
  readonly busyLargeSlots?: ReadonlySet<string> | undefined;
  readonly maxConcurrentLargeSources?: number | undefined;
  readonly containerConcurrency: number;
  readonly httpConcurrency: number;
  readonly days?: readonly IngestionSourceDay[] | undefined;
}): readonly PassExecutionLane[] {
  const maxLarge = Math.max(
    1,
    Math.floor(params.maxConcurrentLargeSources ?? MAX_CONCURRENT_LARGE_SOURCES),
  );

  const largeContainerSources: IngestionSource[] = [];
  const largeHttpSources: IngestionSource[] = [];
  const nonLargeBatch: IngestionSource[] = [];

  for (const source of params.batch) {
    if (params.largeSources.has(source)) {
      if (params.isHttpSource(source)) largeHttpSources.push(source);
      else largeContainerSources.push(source);
    } else {
      nonLargeBatch.push(source);
    }
  }

  const mutableOut: {
    readonly kind: "container" | "http";
    readonly slotName: string;
    readonly sources: IngestionSource[];
  }[] = [];

  const reservedLanesByGroup = new Map<string, number>();
  const firstLargeLaneByGroup = new Map<string, { readonly sources: IngestionSource[] }>();

  const recordLargeLaneGroups = (lane: { readonly sources: IngestionSource[] }) => {
    const laneGroups = new Set<string>();

    for (const source of lane.sources) {
      const group = sharedOriginGroup(source);

      if (group !== null) laneGroups.add(group);
    }

    for (const group of laneGroups) {
      reservedLanesByGroup.set(group, (reservedLanesByGroup.get(group) ?? 0) + 1);

      if (!firstLargeLaneByGroup.has(group)) firstLargeLaneByGroup.set(group, lane);
    }
  };

  if (largeContainerSources.length > 0) {
    const freeSlots = freeLargeSlotNames({
      busyLargeSlots: params.busyLargeSlots ?? new Set(),
      maxConcurrentLargeSources: maxLarge,
    });

    if (freeSlots.length > 0) {
      const lanes = partitionPassLanes(
        largeContainerSources,
        freeSlots.length,
        undefined,
        params.days,
      );

      for (const [index, sources] of lanes.entries()) {
        if (sources.length === 0) continue;

        const slotName = freeSlots[index];

        if (!slotName) continue;

        const lane = {
          kind: "container" as const,
          slotName,
          sources: [...sources],
        };

        mutableOut.push(lane);
        recordLargeLaneGroups(lane);
      }
    }
  }

  if (largeHttpSources.length > 0) {
    const lanes = partitionPassLanes(largeHttpSources, maxLarge, reservedLanesByGroup, params.days);

    for (const [index, sources] of lanes.entries()) {
      if (sources.length === 0) continue;

      const lane = {
        kind: "http" as const,
        slotName: `http-large-${index + 1}`,
        sources: [...sources],
      };

      mutableOut.push(lane);
      recordLargeLaneGroups(lane);
    }
  }

  const remainingNonLarge: IngestionSource[] = [];

  for (const source of nonLargeBatch) {
    const group = sharedOriginGroup(source);

    if (group !== null) {
      const reserved = reservedLanesByGroup.get(group) ?? 0;

      if (reserved >= sharedOriginConcurrencyLimit(group, params.days)) {
        const existingLargeLane = firstLargeLaneByGroup.get(group);

        if (existingLargeLane) {
          existingLargeLane.sources.push(source);
          continue;
        }
      }
    }

    remainingNonLarge.push(source);
  }

  const containerGroups = new Set<string>();

  for (const source of remainingNonLarge) {
    if (!params.isHttpSource(source)) {
      const group = sharedOriginGroup(source);

      if (group !== null) containerGroups.add(group);
    }
  }

  const containerSources: IngestionSource[] = [];
  const httpSources: IngestionSource[] = [];

  for (const source of remainingNonLarge) {
    const group = sharedOriginGroup(source);

    if (params.isHttpSource(source) && (group === null || !containerGroups.has(group)))
      httpSources.push(source);
    else containerSources.push(source);
  }

  if (containerSources.length > 0) {
    const lanes = partitionPassLanes(
      containerSources,
      params.containerConcurrency,
      reservedLanesByGroup,
      params.days,
    );

    for (const [index, sources] of lanes.entries()) {
      if (sources.length === 0) continue;
      mutableOut.push({
        kind: "container",
        slotName: `pool-${index}`,
        sources: [...sources],
      });
    }
  }

  if (httpSources.length > 0) {
    const lanes = partitionPassLanes(
      httpSources,
      params.httpConcurrency,
      reservedLanesByGroup,
      params.days,
    );

    for (const [index, sources] of lanes.entries()) {
      if (sources.length === 0) continue;
      mutableOut.push({
        kind: "http",
        slotName: `http-${index}`,
        sources: [...sources],
      });
    }
  }

  return mutableOut;
}

export function nextRetryAt(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
}): number | null {
  const bySource = new Map(params.days.map((day) => [day.source, day]));
  const cooldownCounts = sharedGroupCooldownCounts(params.days);
  const times: number[] = [];

  for (const source of params.enabledSources) {
    if (params.pausedSources.has(source)) continue;
    const day = bySource.get(source);

    if (
      day &&
      !day.published &&
      !day.validationRejected &&
      !isExhausted(day) &&
      day.lastCompletedAt !== null
    ) {
      const group = sharedOriginGroup(source);
      const groupCount = group !== null ? (cooldownCounts.get(group) ?? 1) : 1;

      times.push(retryAt(day, groupCount));
    }
  }

  return times.length === 0 ? null : Math.min(...times);
}

export function passComplete(params: {
  readonly days: readonly IngestionSourceDay[];
  readonly enabledSources: readonly IngestionSource[];
  readonly pausedSources: ReadonlySet<string>;
}): boolean {
  const bySource = new Map(params.days.map((day) => [day.source, day]));

  const active = params.enabledSources.filter((source) => !params.pausedSources.has(source));

  return (
    active.length > 0 &&
    active.every((source) => {
      const day = bySource.get(source);

      return (
        day !== undefined &&
        (day.published ||
          day.validationRejected ||
          (day.lastCompletedAt !== null && isExhausted(day)))
      );
    })
  );
}
