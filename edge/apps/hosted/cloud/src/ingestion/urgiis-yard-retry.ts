import { Cause, Effect, Option, Schema } from "effect";
import { URGIIS_TENANT_CODES, type UrgiisTenantCode } from "./autonomous-coordinator.ts";
import type { ChunkYardIssue, IngestionDay } from "./contracts.ts";
import {
  type HandoffBucket,
  readCheckpointState,
  readTerminalCursor,
  storeCheckpointState,
  storeTerminalCursor,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import { parseYardIssues } from "./run-diagnostics.ts";
import { mergeTenantsIntoMonolithicState } from "./urgiis-terminal-bridge.ts";

/** Wait roughly one hour before retrying a URG yard whose inventory kept changing. */
export const URGIIS_YARD_RETRY_DELAY_MS = 60 * 60 * 1_000;

/** Maximum per-yard hourly retries on the same UTC day after the main pass. */
export const URGIIS_MAX_YARD_RETRIES_PER_DAY = 3;

const decodeTerminalStateHash = Schema.decodeUnknownOption(
  Schema.Struct({ stateHash: Schema.String }),
);

function asUrgiisTenantCode(code: string): UrgiisTenantCode | null {
  return URGIIS_TENANT_CODES.find((known) => known === code) ?? null;
}

const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /Official yard ownership\/address changed/iu,
  /Official ownership claims/iu,
  /declares supplier|supplier mismatch|unexpected supplier/iu,
  /500-card/iu,
];

const CLOSING_DRIFT_RETRY_RE = /closing graph drift/iu;

/** Returns the URG tenant code when `issue` is a retryable closing-drift block
 * (still changing after self-repair), or `null` for ownership/supplier/500-card
 * blocks and any other failure. */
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

/** Merges a single-tenant URG retry's newly accepted census into the monolithic
 * `terminal-cursor/v1/urgiis.json` so the other 18 tenants' accepted censuses
 * stay intact for tomorrow's run. */
export const mergeUrgiisSingleTenantTerminalCursor = (params: {
  readonly bucket: HandoffBucket;
  readonly tenantCode: UrgiisTenantCode;
  readonly day: typeof IngestionDay.Type;
  readonly record: TerminalCursorRecord;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const singleStatePath = params.record.checkpointStatePath;

    if (!singleStatePath) {
      return yield* storeTerminalCursor(params.bucket, params.record);
    }

    const singleLoaded = yield* readCheckpointState(params.bucket, singleStatePath);

    if (singleLoaded.status !== "found") return false;

    const existing = yield* readTerminalCursor(params.bucket, "urgiis");

    let monoPacked: string | null = null;
    let monoStateHash: string | null = null;

    if (existing.status === "found" && existing.record.checkpointStatePath) {
      const monoLoaded = yield* readCheckpointState(
        params.bucket,
        existing.record.checkpointStatePath,
      );

      if (monoLoaded.status === "found") monoPacked = monoLoaded.packed;

      const decodedHash = decodeTerminalStateHash(existing.record.terminalCursor);

      if (Option.isSome(decodedHash)) monoStateHash = decodedHash.value.stateHash;
    }

    const merged = mergeTenantsIntoMonolithicState(
      params.day,
      params.record.runId,
      monoPacked !== null ? { packedState: monoPacked, stateHash: monoStateHash } : null,
      new Map([[params.tenantCode, { packedState: singleLoaded.packed }]]),
    );

    if (merged === null) {
      return yield* storeTerminalCursor(params.bucket, params.record);
    }

    yield* storeCheckpointState(params.bucket, merged.statePath, merged.packedState);

    return yield* storeTerminalCursor(params.bucket, merged.cursorRecord);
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
