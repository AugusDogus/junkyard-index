import { Effect, Schema } from "effect";
import type { DocumentedOverride, SiteConfig, SourceLimitOverrides } from "./public.ts";

/**
 * Single source of truth for crawler engine limits.
 *
 * Every default is grounded in production ingestion telemetry and audit findings:
 * - Request timeout: 30s default (replaces 16 divergent per-source values from 2s to 120s).
 * - Body byte cap: 4 MiB default (covers >95% of responses safely inside 128 MiB Workers;
 *   50 MiB strickerauto overrides with `bodyMode: "stream"` in the 1 GiB Container).
 * - Cursor size: 512 KiB warning (50% of 1 MiB soft limit); past 1 MiB spills cleanly to R2
 *   instead of failing a crawl.
 * - Census lifetime: 24h default matching the driver's 24h age limit (safe for calton);
 *   urgiis full sweep may override up to 72h with a written DocumentedOverride reason.
 */
export const ENGINE_LIMITS = {
  // Transport & HTTP execution
  requestTimeoutMs: 30_000,
  maxBodyBytes: 4 * 1024 * 1024,
  soloOriginMaxRetries: 2,
  sharedOriginMaxRetries: 0,
  retryBaseBackoffMs: 1_000,
  retryAfterInPlaceCapMs: 60_000,
  retryAfterDeferCapMs: 60 * 60 * 1_000,
  retryAfterSharedOriginDeferCapMs: 15 * 60 * 1_000,
  retryAfterHeaderCeilingMs: 24 * 60 * 60 * 1_000,
  spacingMs: 1_500,
  concurrency: 1,
  maxPagesPerChunk: 50,

  // Chunk & pass wall budgets (matching Cloudflare Worker / Container runner)
  chunkWorkBudgetMs: 180_000,
  chunkHardRpcTimeoutMs: 240_000,
  passSoftDeadlineMs: 420_000,

  // Progress cursor bounds (auto-gzip > 64 KiB, warn >= 512 KiB, R2 spill > 1 MiB, never fail)
  cursorGzipThresholdBytes: 64 * 1024,
  cursorWarnBytes: 512 * 1024,
  cursorSoftLimitBytes: 1_048_576,

  // Census lifetime (24h default; expiry restarts cleanly in-attempt, never a failure)
  censusLifetimeMs: 24 * 60 * 60 * 1_000,
  maxInAttemptRestarts: 1,

  // Second-read drift tolerance (added + removed + changed <= max(3, floor(opening * 0.01)))
  secondReadMinTolerance: 3,
  secondReadToleranceRatio: 0.01,

  // Partial unreadable-slice preservation cap (#1264)
  unreadableSliceMaxRatio: 0.3,

  // Per-yard drop guard
  dropGuardMinPrior: 50,
  dropGuardMaxDropRatio: 0.6,
  dropGuardLargeConfirmDays: 3,
  dropGuardSmallConfirmDays: 2,
  dropGuardConfirmWindowDays: 7,

  // Source-level quality policy floors (unchanged publication contract)
  maxDuplicateRatio: 0.25,
  maxRejectionRatio: 0.1,
  minPriorRetentionRatio: 0.5,
  maxInventoryAgeDays: 30,

  // R2 part sizing (matching CensusPart schema 1,000-vehicle cap)
  maxVehiclesPerPart: 1_000,
  maxReceiptsPerPart: 500,

  // Recorder retention and safety caps
  recorderMaxRawBytes: 55 * 1024 * 1024,
  recorderMaxCompressedBytes: 12 * 1024 * 1024,
  recorderMaxRunCompressedBytes: 256 * 1024 * 1024,
  recorderMaxRunPages: 10_000,
  recorderRetentionSeconds: 7 * 24 * 60 * 60,
} as const;

export const ENGINE_OVERRIDE_BOUNDS = {
  requestTimeoutMs: { min: 5_000, max: 120_000 },
  maxBodyBytes: { min: 256 * 1024, max: 55 * 1024 * 1024 },
  spacingMs: { min: 0, max: 30_000 },
  censusLifetimeMs: { min: 60 * 60 * 1_000, max: 72 * 60 * 60 * 1_000 },
  maxPagesPerChunk: { min: 1, max: 500 },
  concurrency: { min: 1, max: 10 },
  maxInventoryAgeDays: { min: 7, max: 60 },
} as const;

const MIN_OVERRIDE_REASON_LENGTH = 8;

export class LimitOverrideError extends Schema.TaggedError<LimitOverrideError>()(
  "LimitOverrideError",
  {
    field: Schema.String,
    message: Schema.String,
  },
) {}

export interface ResolvedEngineLimits {
  readonly requestTimeoutMs: number;
  readonly maxBodyBytes: number;
  readonly maxRetries: number;
  readonly retryBaseBackoffMs: number;
  readonly retryAfterInPlaceCapMs: number;
  readonly retryAfterDeferCapMs: number;
  readonly retryAfterHeaderCeilingMs: number;
  readonly spacingMs: number;
  readonly concurrency: number;
  readonly maxPagesPerChunk: number;
  readonly chunkWorkBudgetMs: number;
  readonly cursorGzipThresholdBytes: number;
  readonly cursorWarnBytes: number;
  readonly cursorSoftLimitBytes: number;
  readonly censusLifetimeMs: number;
  readonly maxInAttemptRestarts: number;
  readonly maxInventoryAgeDays: number;
}

function validateNumericOverride(
  field: keyof typeof ENGINE_OVERRIDE_BOUNDS,
  override: DocumentedOverride<number> | undefined,
  fallback: number,
): Effect.Effect<number, LimitOverrideError> {
  if (override === undefined) return Effect.succeed(fallback);

  const reason = override.reason.trim();

  if (reason.length < MIN_OVERRIDE_REASON_LENGTH) {
    return Effect.fail(
      new LimitOverrideError({
        field,
        message: `Limit override for ${field} requires a written reason of at least ${MIN_OVERRIDE_REASON_LENGTH} characters explaining why the default (${fallback}) is insufficient.`,
      }),
    );
  }

  const bounds = ENGINE_OVERRIDE_BOUNDS[field];

  if (
    !Number.isFinite(override.value) ||
    override.value < bounds.min ||
    override.value > bounds.max
  ) {
    return Effect.fail(
      new LimitOverrideError({
        field,
        message: `Limit override for ${field} (${override.value}) is outside allowed bounds [${bounds.min}, ${bounds.max}]. Keep within engine bounds or update limits.ts with justification.`,
      }),
    );
  }

  return Effect.succeed(override.value);
}

export const EngineLimits = {
  resolve(
    overrides?: SourceLimitOverrides,
    sharedOriginGroup?: string,
  ): Effect.Effect<ResolvedEngineLimits, LimitOverrideError> {
    return Effect.gen(function* () {
      const requestTimeoutMs = yield* validateNumericOverride(
        "requestTimeoutMs",
        overrides?.requestTimeoutMs,
        ENGINE_LIMITS.requestTimeoutMs,
      );

      const maxBodyBytes = yield* validateNumericOverride(
        "maxBodyBytes",
        overrides?.maxBodyBytes,
        ENGINE_LIMITS.maxBodyBytes,
      );

      const spacingMs = yield* validateNumericOverride(
        "spacingMs",
        overrides?.spacingMs,
        ENGINE_LIMITS.spacingMs,
      );

      const censusLifetimeMs = yield* validateNumericOverride(
        "censusLifetimeMs",
        overrides?.censusLifetimeMs,
        ENGINE_LIMITS.censusLifetimeMs,
      );

      const maxPagesPerChunk = yield* validateNumericOverride(
        "maxPagesPerChunk",
        overrides?.maxPagesPerChunk,
        ENGINE_LIMITS.maxPagesPerChunk,
      );

      const concurrency = yield* validateNumericOverride(
        "concurrency",
        overrides?.concurrency,
        ENGINE_LIMITS.concurrency,
      );

      const maxInventoryAgeDays = yield* validateNumericOverride(
        "maxInventoryAgeDays",
        overrides?.maxInventoryAgeDays,
        ENGINE_LIMITS.maxInventoryAgeDays,
      );

      const isSharedOrigin = sharedOriginGroup !== undefined && sharedOriginGroup.trim().length > 0;

      return {
        requestTimeoutMs,
        maxBodyBytes,
        maxRetries: isSharedOrigin
          ? ENGINE_LIMITS.sharedOriginMaxRetries
          : ENGINE_LIMITS.soloOriginMaxRetries,
        retryBaseBackoffMs: ENGINE_LIMITS.retryBaseBackoffMs,
        retryAfterInPlaceCapMs: ENGINE_LIMITS.retryAfterInPlaceCapMs,
        retryAfterDeferCapMs: isSharedOrigin
          ? ENGINE_LIMITS.retryAfterSharedOriginDeferCapMs
          : ENGINE_LIMITS.retryAfterDeferCapMs,
        retryAfterHeaderCeilingMs: ENGINE_LIMITS.retryAfterHeaderCeilingMs,
        spacingMs,
        concurrency,
        maxPagesPerChunk,
        chunkWorkBudgetMs: ENGINE_LIMITS.chunkWorkBudgetMs,
        cursorGzipThresholdBytes: ENGINE_LIMITS.cursorGzipThresholdBytes,
        cursorWarnBytes: ENGINE_LIMITS.cursorWarnBytes,
        cursorSoftLimitBytes: ENGINE_LIMITS.cursorSoftLimitBytes,
        censusLifetimeMs,
        maxInAttemptRestarts: ENGINE_LIMITS.maxInAttemptRestarts,
        maxInventoryAgeDays,
      };
    });
  },

  /**
   * Derives whether a source requires the 1 GiB container runner rather than
   * the 128 MiB HTTP Worker, eliminating manually maintained duplicate lists.
   */
  requiresContainer(site: SiteConfig): boolean {
    if (site.transport !== "http") return true;

    if (
      site.limits?.maxBodyBytes !== undefined &&
      site.limits.maxBodyBytes.value > ENGINE_LIMITS.maxBodyBytes
    ) {
      return true;
    }

    if (site.yardTransports !== undefined) {
      for (const kind of Object.values(site.yardTransports)) {
        if (kind !== "http") return true;
      }
    }

    return false;
  },
} as const;
