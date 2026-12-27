import { Effect, Schema } from "effect";
import type { DocumentedOverride, SiteConfig, SourceLimitOverrides } from "./public.ts";

/** Single source of truth for crawler engine limits. */
export const ENGINE_LIMITS = {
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
  maxAttemptsPerPage: 3,
  maxRetryLaterAttempts: 4,
  maxCacheAgeSeconds: 300,
  chunkWorkBudgetMs: 180_000,
  cursorWarnBytes: 512 * 1024,
  cursorSoftLimitBytes: 1_048_576,
  censusLifetimeMs: 24 * 60 * 60 * 1_000,
  maxInAttemptRestarts: 1,
  secondReadMinTolerance: 3,
  secondReadToleranceRatio: 0.01,
  unreadableSliceMaxRatio: 0.3,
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

export class LimitOverrideError extends Schema.TaggedError<LimitOverrideError>()(
  "LimitOverrideError",
  { field: Schema.String, message: Schema.String },
) {}

export type ResolvedEngineLimits = {
  readonly [K in keyof typeof ENGINE_LIMITS]: number;
} & { readonly maxRetries: number };

function checkOverride(
  field: keyof typeof ENGINE_OVERRIDE_BOUNDS,
  override: DocumentedOverride<number> | undefined,
): Effect.Effect<number, LimitOverrideError> {
  if (override === undefined) return Effect.succeed(ENGINE_LIMITS[field]);

  if (override.reason.trim().length < 8) {
    return Effect.fail(
      new LimitOverrideError({
        field,
        message: `Limit override for ${field} requires a written reason of at least 8 characters.`,
      }),
    );
  }

  const { min, max } = ENGINE_OVERRIDE_BOUNDS[field];

  if (!Number.isFinite(override.value) || override.value < min || override.value > max) {
    return Effect.fail(
      new LimitOverrideError({
        field,
        message: `Limit override for ${field} (${override.value}) is outside [${min}, ${max}].`,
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
      const shared = sharedOriginGroup !== undefined && sharedOriginGroup.trim().length > 0;

      return {
        ...ENGINE_LIMITS,
        requestTimeoutMs: yield* checkOverride("requestTimeoutMs", overrides?.requestTimeoutMs),
        maxBodyBytes: yield* checkOverride("maxBodyBytes", overrides?.maxBodyBytes),
        spacingMs: yield* checkOverride("spacingMs", overrides?.spacingMs),
        censusLifetimeMs: yield* checkOverride("censusLifetimeMs", overrides?.censusLifetimeMs),
        maxPagesPerChunk: yield* checkOverride("maxPagesPerChunk", overrides?.maxPagesPerChunk),
        maxRetries: shared
          ? ENGINE_LIMITS.sharedOriginMaxRetries
          : ENGINE_LIMITS.soloOriginMaxRetries,
        retryAfterDeferCapMs: shared
          ? ENGINE_LIMITS.retryAfterSharedOriginDeferCapMs
          : ENGINE_LIMITS.retryAfterDeferCapMs,
      };
    });
  },

  requiresContainer: (site: SiteConfig): boolean =>
    site.transport !== "http" ||
    (site.limits?.maxBodyBytes !== undefined &&
      site.limits.maxBodyBytes.value > ENGINE_LIMITS.maxBodyBytes) ||
    Object.values(site.yardTransports ?? {}).some((kind) => kind !== "http"),
} as const;
