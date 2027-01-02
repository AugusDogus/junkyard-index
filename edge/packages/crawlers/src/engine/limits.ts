import { CONTAINER_CHUNK_WALL_LIMIT_MS } from "@junkyard-index/inventory/chunk-limits";
import { Effect, Schema } from "effect";
import type { DocumentedOverride, SourceLimitOverrides } from "./public.ts";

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
  maxChallengeDeferrals: 4,
  maxRetryLaterAttempts: 4,
  maxCacheAgeSeconds: 43_200,
  chunkWorkBudgetMs: CONTAINER_CHUNK_WALL_LIMIT_MS,
  cursorWarnBytes: 512 * 1024,
  cursorSoftLimitBytes: 1_048_576,
  censusLifetimeMs: 24 * 60 * 60 * 1_000,
  maxInAttemptRestarts: 1,
  statedTotalMinTolerance: 3,
  statedTotalToleranceRatio: 0.05,
  notReadMaxRatio: 0.3,
  maxVehiclesPerPart: 1_000,
  photoMirrorTimeoutMs: 12_000,
  photoMirrorSpacingMs: 200,
  maxPhotoMirrorsPerChunk: 50,
  photoCircuitBreakerThreshold: 5,
} as const;

const BOUNDS = {
  requestTimeoutMs: [5_000, 120_000],
  maxBodyBytes: [256 * 1024, 55 * 1024 * 1024],
  spacingMs: [0, 30_000],
  censusLifetimeMs: [60 * 60 * 1_000, 72 * 60 * 60 * 1_000],
  maxPagesPerChunk: [1, 500],
  maxAttemptsPerPage: [1, 10],
  notReadMaxRatio: [0.01, 0.3],
} as const;

export class LimitOverrideError extends Schema.TaggedError<LimitOverrideError>()(
  "LimitOverrideError",
  { field: Schema.String, message: Schema.String },
) {}

export type ResolvedEngineLimits = { readonly [K in keyof typeof ENGINE_LIMITS]: number } & {
  readonly maxRetries: number;
};

function check(
  field: keyof typeof BOUNDS,
  override: DocumentedOverride<number> | undefined,
): Effect.Effect<number, LimitOverrideError> {
  if (override === undefined) return Effect.succeed(ENGINE_LIMITS[field]);

  const [min, max] = BOUNDS[field];

  const err =
    override.reason.trim().length < 8
      ? `Override for ${field} needs a reason (>= 8 chars).`
      : !Number.isFinite(override.value) || override.value < min || override.value > max
        ? `Override for ${field} (${override.value}) outside [${min}, ${max}].`
        : null;

  return err !== null
    ? Effect.fail(new LimitOverrideError({ field, message: err }))
    : Effect.succeed(override.value);
}

export const EngineLimits = {
  resolve(
    overrides?: SourceLimitOverrides,
    sharedOriginGroup?: string,
  ): Effect.Effect<ResolvedEngineLimits, LimitOverrideError> {
    return Effect.gen(function* () {
      const shared = (sharedOriginGroup?.trim().length ?? 0) > 0;

      return {
        ...ENGINE_LIMITS,
        requestTimeoutMs: yield* check("requestTimeoutMs", overrides?.requestTimeoutMs),
        maxBodyBytes: yield* check("maxBodyBytes", overrides?.maxBodyBytes),
        spacingMs: yield* check("spacingMs", overrides?.spacingMs),
        censusLifetimeMs: yield* check("censusLifetimeMs", overrides?.censusLifetimeMs),
        maxPagesPerChunk: yield* check("maxPagesPerChunk", overrides?.maxPagesPerChunk),
        maxAttemptsPerPage: yield* check("maxAttemptsPerPage", overrides?.maxAttemptsPerPage),
        notReadMaxRatio: yield* check("notReadMaxRatio", overrides?.notReadMaxRatio),
        maxRetries: shared
          ? ENGINE_LIMITS.sharedOriginMaxRetries
          : ENGINE_LIMITS.soloOriginMaxRetries,
        retryAfterDeferCapMs: shared
          ? ENGINE_LIMITS.retryAfterSharedOriginDeferCapMs
          : ENGINE_LIMITS.retryAfterDeferCapMs,
      };
    });
  },

  statedTotalDisagreement(observed: number, claimed: number | null): string | null {
    if (claimed === null) return null;

    const tol = Math.max(
      ENGINE_LIMITS.statedTotalMinTolerance,
      Math.floor(claimed * ENGINE_LIMITS.statedTotalToleranceRatio),
    );

    const delta = Math.abs(observed - claimed);

    return delta <= tol
      ? null
      : `Observed ${observed} unique vehicles against stated total ${claimed} (delta ${delta} > tolerance ${tol}).`;
  },
} as const;
