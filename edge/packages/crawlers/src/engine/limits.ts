import { Effect, Schema } from "effect";
import type { DocumentedOverride, SiteConfig, SourceLimitOverrides } from "./public.ts";

/**
 * Single source of truth for crawler engine limits.
 *
 * Drop guard, publication quality ratios, and inventory-age publishing rules
 * stay owned by the driver and publisher (single owner).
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
  maxPagesPerChunk: 50,

  // Cache freshness ceiling (cached responses older than 5 min or STALE/UPDATING trigger uncached retry)
  maxCacheAgeSeconds: 300,

  // Chunk wall budget (matching Cloudflare Worker / Container runner)
  chunkWorkBudgetMs: 180_000,

  // R2 cursor size warning bounds (cursor always stored in R2; warn at 512 KiB and 1 MiB, never fail)
  cursorWarnBytes: 512 * 1024,
  cursorSoftLimitBytes: 1_048_576,

  // Census lifetime (24h default; 72h URG override; 1st expiry restarts cleanly, 2nd fails)
  censusLifetimeMs: 24 * 60 * 60 * 1_000,
  maxInAttemptRestarts: 1,

  // Second-read drift tolerance (added + removed + changed <= max(3, floor(opening * 0.01)))
  secondReadMinTolerance: 3,
  secondReadToleranceRatio: 0.01,

  // Unsettled share cap (unreadable slices + conflicts + waitingForVin + closing-failed pages <= 30%)
  unreadableSliceMaxRatio: 0.3,

  // R2 part sizing (matching CensusPart schema 1,000-vehicle cap)
  maxVehiclesPerPart: 1_000,
  maxReceiptsPerPart: 500,
} as const;

export const ENGINE_OVERRIDE_BOUNDS = {
  requestTimeoutMs: { min: 5_000, max: 120_000 },
  maxBodyBytes: { min: 256 * 1024, max: 55 * 1024 * 1024 },
  spacingMs: { min: 0, max: 30_000 },
  censusLifetimeMs: { min: 60 * 60 * 1_000, max: 72 * 60 * 60 * 1_000 },
  maxPagesPerChunk: { min: 1, max: 500 },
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
  readonly maxPagesPerChunk: number;
  readonly maxCacheAgeSeconds: number;
  readonly chunkWorkBudgetMs: number;
  readonly cursorWarnBytes: number;
  readonly cursorSoftLimitBytes: number;
  readonly censusLifetimeMs: number;
  readonly maxInAttemptRestarts: number;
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
        message: `Limit override for ${field} (${override.value}) is outside allowed bounds [${bounds.min}, ${bounds.max}].`,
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
      const num = (f: keyof typeof ENGINE_OVERRIDE_BOUNDS) =>
        validateNumericOverride(f, overrides?.[f], ENGINE_LIMITS[f]);

      const requestTimeoutMs = yield* num("requestTimeoutMs");
      const maxBodyBytes = yield* num("maxBodyBytes");
      const spacingMs = yield* num("spacingMs");
      const censusLifetimeMs = yield* num("censusLifetimeMs");
      const maxPagesPerChunk = yield* num("maxPagesPerChunk");
      const isShared = sharedOriginGroup !== undefined && sharedOriginGroup.trim().length > 0;

      return {
        requestTimeoutMs,
        maxBodyBytes,
        maxRetries: isShared
          ? ENGINE_LIMITS.sharedOriginMaxRetries
          : ENGINE_LIMITS.soloOriginMaxRetries,
        retryBaseBackoffMs: ENGINE_LIMITS.retryBaseBackoffMs,
        retryAfterInPlaceCapMs: ENGINE_LIMITS.retryAfterInPlaceCapMs,
        retryAfterDeferCapMs: isShared
          ? ENGINE_LIMITS.retryAfterSharedOriginDeferCapMs
          : ENGINE_LIMITS.retryAfterDeferCapMs,
        retryAfterHeaderCeilingMs: ENGINE_LIMITS.retryAfterHeaderCeilingMs,
        spacingMs,
        maxPagesPerChunk,
        maxCacheAgeSeconds: ENGINE_LIMITS.maxCacheAgeSeconds,
        chunkWorkBudgetMs: ENGINE_LIMITS.chunkWorkBudgetMs,
        cursorWarnBytes: ENGINE_LIMITS.cursorWarnBytes,
        cursorSoftLimitBytes: ENGINE_LIMITS.cursorSoftLimitBytes,
        censusLifetimeMs,
        maxInAttemptRestarts: ENGINE_LIMITS.maxInAttemptRestarts,
      };
    });
  },

  requiresContainer(site: SiteConfig): boolean {
    return (
      site.transport !== "http" ||
      (site.limits?.maxBodyBytes !== undefined &&
        site.limits.maxBodyBytes.value > ENGINE_LIMITS.maxBodyBytes) ||
      Object.values(site.yardTransports ?? {}).some((kind) => kind !== "http")
    );
  },
} as const;
