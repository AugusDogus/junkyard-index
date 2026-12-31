import { RuntimeContext } from "alchemy";
import { Cause, Effect, Option, Schema } from "effect";
import {
  URGIIS_TENANT_CODES,
  tenantYardCodes,
  type UrgiisTenantCode,
} from "./autonomous-coordinator.ts";
import type { ChunkYardIssue, IngestionDay } from "./contracts.ts";
import {
  type HandoffBucket,
  readCheckpointState,
  readRunDiagnostics,
  readTerminalCursor,
  storeCheckpointState,
  storeTerminalCursor,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import { parseYardIssues } from "./run-diagnostics.ts";
import {
  mergeTenantsIntoMonolithicState,
  parsePackedCensusState,
} from "./urgiis-terminal-bridge.ts";

/** Wait roughly one hour before retrying a URG yard whose inventory kept changing. */
export const URGIIS_YARD_RETRY_DELAY_MS = 60 * 60 * 1_000;

/** Short backoff when a shared-origin peer (like `pratt`) is running, so we
 * do not consume a retry attempt without crawling. */
export const URGIIS_SHARED_GROUP_DEFER_DELAY_MS = 5 * 60 * 1_000;

/** Maximum per-yard hourly retries on the same UTC day after the main pass. */
export const URGIIS_MAX_YARD_RETRIES_PER_DAY = 3;

const decodeTerminalStateHash = Schema.decodeUnknownOption(
  Schema.Struct({ stateHash: Schema.NonEmptyString }),
);

function asUrgiisTenantCode(code: string): UrgiisTenantCode | null {
  return URGIIS_TENANT_CODES.find((known) => known === code) ?? null;
}

const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /Official yard ownership\/address changed/iu,
  /Official ownership claims/iu,
  /declares supplier|supplier mismatch|unexpected supplier|supplier identity changed/iu,
  /500-card/iu,
];

const CLOSING_DRIFT_RETRY_RE =
  /closing graph drift \(still changing after self-repair\)|closing graph drift:.*(?:literal directory paths or labels changed|published directory control appeared|badges changed by)/iu;

/** Returns the URG tenant code when `issue` is a retryable closing-drift block
 * (directory path/label/control drift or badge-count drift), or `null` for
 * ownership/supplier/500-card blocks and any other failure. */
export function classifyUrgiisClosingDriftRetry(issue: ChunkYardIssue): UrgiisTenantCode | null {
  if (issue.disposition !== "blocked") return null;

  const code = asUrgiisTenantCode(issue.code);

  if (code === null) return null;

  if (NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(issue.reason))) return null;

  return CLOSING_DRIFT_RETRY_RE.test(issue.reason) ? code : null;
}

/** Picks URG tenants eligible for a same-day hourly per-yard retry from run
 * diagnostics (only closing-drift blocks that stayed unsettled after the
 * single immediate self-repair round). */
export function selectUrgiisClosingDriftRetryTenants(
  diagnosticsText: string | null,
): readonly UrgiisTenantCode[] {
  if (diagnosticsText === null) return [];

  const retryable: UrgiisTenantCode[] = [];
  const seen = new Set<UrgiisTenantCode>();

  for (const issue of parseYardIssues(diagnosticsText)) {
    const code = classifyUrgiisClosingDriftRetry(issue);

    if (code === null || seen.has(code)) continue;

    seen.add(code);
    retryable.push(code);
  }

  return retryable;
}

/** Decides whether a failed/blocked URG single-tenant retry is still eligible
 * for another hourly attempt. Uses the retry run's own yard issues when present
 * for `tenantCode`, and falls back to the main run's latest diagnostics when
 * the retry wrote no diagnostics file or recorded no yard issue for
 * `tenantCode` (for example after an HTTP 503 or RPC error before closing). */
export const canRetryUrgiisTenantFromDiagnostics = (params: {
  readonly bucket: HandoffBucket;
  readonly day: typeof IngestionDay.Type;
  readonly tenantCode: UrgiisTenantCode;
  readonly runId: string | undefined;
}): Effect.Effect<boolean, unknown> =>
  Effect.gen(function* () {
    const tenantYards = new Set(tenantYardCodes(params.tenantCode));

    const hasIssueForTenant = (issues: readonly ChunkYardIssue[]) =>
      issues.some((issue) => issue.code === params.tenantCode || tenantYards.has(issue.code));

    if (params.runId !== undefined) {
      const retryDiag = yield* readRunDiagnostics(
        params.bucket,
        params.day,
        "urgiis",
        params.runId,
      );

      if (retryDiag !== null) {
        const retryIssues = parseYardIssues(retryDiag);

        if (hasIssueForTenant(retryIssues)) {
          return retryIssues.some(
            (issue) => classifyUrgiisClosingDriftRetry(issue) === params.tenantCode,
          );
        }
      }
    }

    const latestDiag = yield* readRunDiagnostics(params.bucket, params.day, "urgiis");

    return selectUrgiisClosingDriftRetryTenants(latestDiag).includes(params.tenantCode);
  });

/** After the main URG pass publishes: queues same-day hourly per-yard retries
 * for unsettled closing-drift tenants and returns the yard codes held back
 * from immediate unread reporting until retries succeed or exhaust. */
export const scheduleUrgiisYardRetries = (params: {
  readonly bucket: HandoffBucket;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly nowMs: number;
  readonly enqueue: (request: {
    readonly day: typeof IngestionDay.Type;
    readonly sources: readonly ["urgiis"];
    readonly republish: true;
    readonly urgiisRetry: { readonly tenantCode: UrgiisTenantCode; readonly attempt: number };
    readonly notBefore: number;
  }) => Effect.Effect<{ readonly accepted: boolean }, unknown>;
}): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    const diagText = yield* readRunDiagnostics(params.bucket, params.day, "urgiis", params.runId);
    const retryable = selectUrgiisClosingDriftRetryTenants(diagText);
    const queuedYards = new Set<string>();

    for (const tenantCode of retryable) {
      const enqueued = yield* params
        .enqueue({
          day: params.day,
          sources: ["urgiis"],
          republish: true,
          urgiisRetry: { tenantCode, attempt: 1 },
          notBefore: params.nowMs + URGIIS_YARD_RETRY_DELAY_MS,
        })
        .pipe(Effect.catchCause(() => Effect.succeed(null)));

      if (enqueued?.accepted) {
        for (const yard of tenantYardCodes(tenantCode)) queuedYards.add(yard);
      }
    }

    return queuedYards;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Failed to schedule hourly URG per-yard retries", {
            day: params.day,
            runId: params.runId,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(new Set<string>())),
    ),
  );

/** Merges a single-tenant URG retry's newly accepted census into the monolithic
 * `terminal-cursor/v1/urgiis.json` so the other 18 tenants' accepted censuses
 * stay intact for tomorrow's run. Fails closed (`false`) unless BOTH the
 * existing monolithic cursor and its state blob load cleanly and pass the hash
 * check, so an R2 read error can never wipe sibling tenants' crawl evidence. */
export const mergeUrgiisSingleTenantTerminalCursor = (params: {
  readonly bucket: HandoffBucket;
  readonly tenantCode: UrgiisTenantCode;
  readonly day: typeof IngestionDay.Type;
  readonly record: TerminalCursorRecord;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const skip = (
      reason: string,
      extra?: { readonly status?: string; readonly statePath?: string },
    ) =>
      Effect.logWarning(`Skipping single-tenant URG terminal cursor merge: ${reason}`, {
        tenantCode: params.tenantCode,
        day: params.day,
        runId: params.record.runId,
        ...extra,
      }).pipe(Effect.as(false));

    const singleStatePath = params.record.checkpointStatePath;

    if (!singleStatePath) return false;

    const singleLoaded = yield* readCheckpointState(params.bucket, singleStatePath);

    if (singleLoaded.status !== "found" || parsePackedCensusState(singleLoaded.packed) === null)
      return false;

    const existing = yield* readTerminalCursor(params.bucket, "urgiis");

    if (existing.status !== "found" || !existing.record.checkpointStatePath)
      return yield* skip("existing monolithic cursor unavailable", { status: existing.status });

    const decodedHash = decodeTerminalStateHash(existing.record.terminalCursor);

    if (Option.isNone(decodedHash))
      return yield* skip("existing monolithic cursor missing stateHash");

    const monoStateHash = decodedHash.value.stateHash;

    const monoLoaded = yield* readCheckpointState(
      params.bucket,
      existing.record.checkpointStatePath,
    );

    if (monoLoaded.status !== "found")
      return yield* skip("existing monolithic state blob unavailable", {
        statePath: existing.record.checkpointStatePath,
        status: monoLoaded.status,
      });

    if (parsePackedCensusState(monoLoaded.packed, monoStateHash) === null)
      return yield* skip("existing monolithic state failed integrity check", {
        statePath: existing.record.checkpointStatePath,
      });

    const merged = mergeTenantsIntoMonolithicState(
      params.day,
      params.record.runId,
      { packedState: monoLoaded.packed, stateHash: monoStateHash },
      new Map([[params.tenantCode, { packedState: singleLoaded.packed }]]),
    );

    if (merged === null) return false;

    yield* storeCheckpointState(params.bucket, merged.statePath, merged.packedState);

    const saved = yield* storeTerminalCursor(params.bucket, merged.cursorRecord);

    if (saved && params.bucket.delete && singleStatePath !== merged.statePath) {
      yield* params.bucket.delete(singleStatePath).pipe(
        Effect.provide(RuntimeContext.phantom),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to delete superseded single-yard URG state blob", {
                tenantCode: params.tenantCode,
                day: params.day,
                runId: params.record.runId,
                singleStatePath,
                cause: Cause.pretty(cause).slice(0, 500),
              }),
        ),
      );
    }

    return saved;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Failed to merge single-tenant URG terminal cursor", {
            tenantCode: params.tenantCode,
            day: params.day,
            runId: params.record.runId,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(false)),
    ),
  );
