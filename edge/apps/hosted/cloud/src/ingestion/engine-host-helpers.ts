import type { LimitOverrideError } from "@junkyard-index/crawlers/engine/limits";
import {
  ENGINE_PROGRESS_R2_PREFIX,
  EngineProgress,
  type EngineCursorEnvelope,
  type EnginePartStore,
  type PartStoreError,
  type RunKeyScope,
  type VehiclePartRef,
} from "@junkyard-index/crawlers/engine/progress";
import type {
  AcceptedYard,
  IngestionDay as EngineIngestionDay,
  JsonValue,
  KeptYard,
  SourceDefinition,
  TransportKind,
  YardDefinition,
} from "@junkyard-index/crawlers/engine/public";
import {
  ChunkRunOutcome,
  isAcceptedYard,
  isKeptYard,
  runEngineChunk,
  type RunEngineChunkInput,
} from "@junkyard-index/crawlers/engine/runner";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import type {
  CensusKeptVehicle,
  CensusKeptYard,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import { ChunkRunnerError } from "./container-client.ts";
import type { ChunkResponse, ChunkYardIssue } from "./contracts.ts";

const ENGINE_PARTS_R2_PREFIX = "engine-parts";

export function isCorruptOrMissingPartStoreError(err: PartStoreError): boolean {
  return (
    err.operation === "missing" ||
    err.operation === "integrity" ||
    err.operation === "decode" ||
    err.operation === "ownership"
  );
}

export interface RegisteredEngineSource {
  readonly source: IngestionSource;
  readonly transport: TransportKind;
  readonly runChunk: (
    input: Omit<RunEngineChunkInput<never, undefined>, "definition">,
  ) => Effect.Effect<ChunkRunOutcome, LimitOverrideError | PartStoreError>;
}

export function registerEngineSource<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
): RegisteredEngineSource {
  return {
    source: definition.source,
    transport: definition.site.transport,
    runChunk: (input) =>
      runEngineChunk({
        ...input,
        definition,
      }),
  };
}

export function enginePartsPrefixForRun(scope: RunKeyScope): string {
  return `${ENGINE_PARTS_R2_PREFIX}/${scope.day}/${scope.source}/${scope.runId}/`;
}

export function toEnginePartR2Key(scope: RunKeyScope, logicalKey: string): string {
  const progressPrefix = `${ENGINE_PROGRESS_R2_PREFIX}/`;

  if (logicalKey.startsWith(progressPrefix)) {
    return `${ENGINE_PARTS_R2_PREFIX}/${logicalKey.slice(progressPrefix.length)}`;
  }

  if (logicalKey.startsWith(`${ENGINE_PARTS_R2_PREFIX}/`)) {
    return logicalKey;
  }

  return `${enginePartsPrefixForRun(scope)}${logicalKey.replace(/^\/+/u, "")}`;
}

const nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const EngineCursorEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  cursorKey: Schema.NonEmptyString,
  sha256,
  compressedBytes: nat,
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: Schema.NonEmptyString,
  counts: Schema.Struct({
    raw: nat,
    accepted: nat,
    rejected: nat,
    duplicates: nat,
    pagesDone: nat,
    totalBytes: nat,
  }),
});

const EngineHostCursorSchema = Schema.Struct({
  __unifiedEngine: Schema.Literal(1),
  envelope: EngineCursorEnvelopeSchema,
});

type EngineHostCursor = typeof EngineHostCursorSchema.Type;

export const decodeEngineHostCursor = Schema.decodeUnknownOption(EngineHostCursorSchema);
export const isUnifiedEngineHostCursor = Schema.is(EngineHostCursorSchema);

const UTC_DAY_MS = 86_400_000;

function utcCalendarDayDiff(earlierDay: string, laterDay: string): number {
  return Math.round(
    (Date.parse(`${laterDay}T00:00:00.000Z`) - Date.parse(`${earlierDay}T00:00:00.000Z`)) /
      UTC_DAY_MS,
  );
}

export function isResumableEngineEnvelope(
  envelope: Pick<EngineCursorEnvelope, "source" | "day">,
  source: IngestionSource,
  requestDay: string,
  maxCarryoverDays: number,
): boolean {
  if (envelope.source !== source) return false;

  const dayDiff = utcCalendarDayDiff(envelope.day, requestDay);
  const maxDays = Math.max(0, Math.floor(maxCarryoverDays));

  return dayDiff >= 0 && dayDiff <= maxDays;
}

export function extractEngineHostCursorPartsPrefix(
  cursor: ChunkResponse["cursor"],
  source: IngestionSource,
): { readonly day: string; readonly runId: string; readonly prefix: string } | null {
  const decoded = decodeEngineHostCursor(cursor);

  if (Option.isNone(decoded) || decoded.value.envelope.source !== source) return null;

  const { day, runId } = decoded.value.envelope;

  return {
    day,
    runId,
    prefix: `${ENGINE_PARTS_R2_PREFIX}/${day}/${source}/${runId}/`,
  };
}

function encodeEngineHostCursor(envelope: EngineCursorEnvelope): EngineHostCursor {
  return {
    __unifiedEngine: 1,
    envelope,
  };
}

export function toEngineCursorEnvelope(
  raw: typeof EngineCursorEnvelopeSchema.Type,
): EngineCursorEnvelope {
  return {
    ...raw,
    // SAFETY: EngineCursorEnvelopeSchema validated exact YYYY-MM-DD day format.
    day: raw.day as EngineIngestionDay,
  };
}

function toCensusYard(source: IngestionSource, yard: YardDefinition): CensusYard {
  return {
    source,
    code: yard.code,
    name: yard.name,
    operator: yard.operator,
    address: yard.address,
    city: yard.city,
    state: yard.state,
    postalCode: yard.postalCode,
    lat: yard.lat,
    lng: yard.lng,
    websiteUrl: yard.websiteUrl,
    phone: yard.phone,
    email: yard.email,
  };
}

function toKeptYardIssues(keptYards: readonly KeptYard[]): ChunkYardIssue[] {
  return keptYards.map((kept) => ({
    code: kept.code,
    disposition: "preserved" as const,
    reason: `${kept.reason}: ${kept.detail}`,
  }));
}

function toCensusKeptYards(acceptedYards: readonly AcceptedYard[]): CensusKeptYard[] {
  const result: CensusKeptYard[] = [];

  for (const outcome of acceptedYards) {
    const vehicles: CensusKeptVehicle[] = outcome.keptVehicles.map((entry) => ({
      vin: entry.vin,
      reason: entry.reason,
    }));

    const [first, ...rest] = vehicles;

    if (first !== undefined) {
      result.push({
        code: outcome.yard.code,
        vehicles: [first, ...rest],
      });
    }
  }

  return result;
}

function readAcceptedVehicles(
  partStore: EnginePartStore,
  vehicleParts: readonly VehiclePartRef[],
  acceptedYardCodes: ReadonlySet<string>,
): Effect.Effect<readonly CensusVehicle[], PartStoreError> {
  return Effect.forEach(vehicleParts, (ref) => EngineProgress.readVehiclePart(partStore, ref)).pipe(
    Effect.map((lists) => {
      const seenVins = new Set<string>();
      const vehicles: CensusVehicle[] = [];

      for (const list of lists) {
        for (const entry of list) {
          if (!acceptedYardCodes.has(entry.vehicle.locationCode)) continue;

          if (seenVins.has(entry.vehicle.vin)) continue;

          seenVins.add(entry.vehicle.vin);
          const { sourceMake, sourceModel, ...baseVehicle } = entry.vehicle;
          vehicles.push({
            ...baseVehicle,
            ...(sourceMake !== undefined ? { sourceMake } : undefined),
            ...(sourceModel !== undefined ? { sourceModel } : undefined),
          });
        }
      }

      return vehicles;
    }),
  );
}

export interface CleanupableEnginePartStore extends EnginePartStore {
  readonly cleanup: () => Effect.Effect<void>;
}

/**
 * Translates a `ChunkRunOutcome` into the standard `ChunkResponse` wire shape
 * shared by both in-Worker and container-hosted unified engine runners.
 */
export function translateEngineChunkOutcome(params: {
  readonly source: IngestionSource;
  readonly outcome: ChunkRunOutcome;
  readonly partStore: CleanupableEnginePartStore;
  readonly prevPagesDone: number;
  readonly restartFlag: boolean;
  readonly elapsedMs: number;
}): Effect.Effect<ChunkResponse, ChunkRunnerError> {
  const { source, outcome, partStore, prevPagesDone, restartFlag, elapsedMs } = params;

  return ChunkRunOutcome.$match(outcome, {
    Continue: ({ cursor, diagnostics }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
      const restarted = restartFlag || diagnostics.restartedFromExpiry;
      const effectivePrevPagesDone = restarted ? 0 : prevPagesDone;

      return Effect.succeed({
        source,
        status: "paused" as const,
        terminal: false,
        cursor: encodeEngineHostCursor(cursor),
        pagesProcessed: Math.max(0, cursor.counts.pagesDone - effectivePrevPagesDone),
        raw: 0,
        processed: 0,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
        ...(restarted ? { restart: true } : undefined),
        ...(diagnostics.warnings.length > 0 ? { warnings: [...diagnostics.warnings] } : undefined),
      });
    },

    Defer: ({
      cursor,
      deferMs,
      reason,
      httpStatus,
      diagnostics,
    }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
      const restarted = restartFlag || diagnostics.restartedFromExpiry;
      const effectivePrevPagesDone = restarted ? 0 : prevPagesDone;
      const boundedDeferMs = Math.max(1, Math.ceil(deferMs));
      const warnings = [...diagnostics.warnings, reason];
      const isRefusal = httpStatus === 403 || httpStatus === 429;

      return Effect.succeed({
        source,
        status: "paused" as const,
        terminal: false,
        cursor: encodeEngineHostCursor(cursor),
        pagesProcessed: Math.max(0, cursor.counts.pagesDone - effectivePrevPagesDone),
        raw: 0,
        processed: 0,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
        warnings,
        ...(restarted ? { restart: true } : undefined),
        deferral: {
          status: httpStatus ?? 503,
          retryAfter: String(Math.ceil(boundedDeferMs / 1_000)),
          elapsedMs,
          kind: isRefusal ? ("refusal" as const) : ("transient" as const),
          message: reason,
        },
        retryAfterMs: boundedDeferMs,
      });
    },

    RetryLater: ({
      cursor,
      retryAfterMs,
      reason,
      diagnostics,
    }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
      const restarted = restartFlag || diagnostics.restartedFromExpiry;
      const effectivePrevPagesDone = restarted ? 0 : prevPagesDone;
      const boundedRetryMs = Math.max(1, Math.ceil(retryAfterMs));
      const warnings = [...diagnostics.warnings, reason];

      // Intentionally omit `yardIssues` on RetryLater: census-driver.ts carries
      // recorded `disposition: "preserved"` yard issues forward in checkpoint
      // diagnostics and would strip the yard on the next healthy retry pass.
      return Effect.succeed({
        source,
        status: "paused" as const,
        terminal: false,
        cursor: encodeEngineHostCursor(cursor),
        pagesProcessed: Math.max(0, cursor.counts.pagesDone - effectivePrevPagesDone),
        raw: 0,
        processed: 0,
        rejected: 0,
        duplicateVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
        warnings,
        ...(restarted ? { restart: true } : undefined),
        deferral: {
          status: 503,
          retryAfter: String(Math.ceil(boundedRetryMs / 1_000)),
          elapsedMs,
          kind: "transient" as const,
          message: reason,
        },
        retryAfterMs: boundedRetryMs,
      });
    },

    Failed: ({
      reason,
      outcomes: yardOutcomes,
      diagnostics,
    }): Effect.Effect<ChunkResponse, ChunkRunnerError> => {
      const keptOutcomes = yardOutcomes.filter(isKeptYard);
      const yardIssues = toKeptYardIssues(keptOutcomes);

      return partStore.cleanup().pipe(
        Effect.as({
          source,
          status: "failed" as const,
          terminal: false,
          cursor: null,
          pagesProcessed: 0,
          raw: 0,
          processed: 0,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: [],
          yards: [],
          observedVins: [],
          errors: [reason],
          ...(diagnostics.warnings.length > 0
            ? { warnings: [...diagnostics.warnings] }
            : undefined),
          ...(yardIssues.length > 0 ? { yardIssues } : undefined),
          failureKind: "transient" as const,
        }),
      );
    },

    Complete: ({
      cursor,
      outcomes: yardOutcomes,
      vehicleParts,
      counts,
      contactChecks,
      diagnostics,
    }): Effect.Effect<ChunkResponse, ChunkRunnerError> =>
      Effect.gen(function* () {
        const acceptedOutcomes = yardOutcomes.filter(isAcceptedYard);
        const keptOutcomes = yardOutcomes.filter(isKeptYard);
        const yardIssues = toKeptYardIssues(keptOutcomes);

        if (acceptedOutcomes.length === 0) {
          yield* partStore.cleanup();

          return {
            source,
            status: "failed" as const,
            terminal: false,
            cursor: null,
            pagesProcessed: Math.max(0, counts.pagesDone - prevPagesDone),
            raw: counts.raw,
            processed: counts.accepted + counts.rejected + counts.duplicates,
            rejected: counts.rejected,
            duplicateVehicles: counts.duplicates,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [`Unified engine completed with zero accepted yards for ${source}.`],
            ...(diagnostics.warnings.length > 0
              ? { warnings: [...diagnostics.warnings] }
              : undefined),
            ...(yardIssues.length > 0 ? { yardIssues } : undefined),
            failureKind: "transient" as const,
          } satisfies ChunkResponse;
        }

        const acceptedYardCodes = new Set(acceptedOutcomes.map((o) => o.yard.code));

        const readResult = yield* readAcceptedVehicles(
          partStore,
          vehicleParts,
          acceptedYardCodes,
        ).pipe(
          Effect.map((vehicles) => ({ kind: "ok" as const, vehicles })),
          Effect.catchIf(isCorruptOrMissingPartStoreError, (err) =>
            partStore.cleanup().pipe(
              Effect.as({
                kind: "restart" as const,
                reason: `Finalized engine vehicle part was missing or corrupt for ${source} (${err.message}); restarting cleanly.`,
              }),
            ),
          ),
          Effect.mapError((err) => {
            const isTransientRead = err.operation === "get";

            return new ChunkRunnerError({
              message: `Failed to read finalized unified engine vehicle parts for ${source}: ${err.message}`,
              transient: isTransientRead,
              ...(isTransientRead ? { status: 503 } : undefined),
            });
          }),
        );

        if (readResult.kind === "restart") {
          return {
            source,
            status: "paused" as const,
            terminal: false,
            cursor: null,
            restart: true,
            pagesProcessed: 0,
            raw: 0,
            processed: 0,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
            warnings: [readResult.reason],
            deferral: {
              status: 503,
              retryAfter: "1",
              elapsedMs,
              kind: "transient" as const,
              message: readResult.reason,
            },
            retryAfterMs: 1_000,
          } satisfies ChunkResponse;
        }

        const vehicles = readResult.vehicles;
        const yards = acceptedOutcomes.map((o) => toCensusYard(source, o.yard));
        const keptYards = toCensusKeptYards(acceptedOutcomes);

        const observedVins = vehicles.map((v) => ({
          vin: v.vin,
          locationCode: v.locationCode,
        }));

        // Scope duplicate and rejection counters to AcceptedYard outcomes only
        // so a held (KeptYard) yard's duplicates or rows never trip the
        // source-wide 25% duplicate cap for healthy yards.
        const rejected = acceptedOutcomes.reduce((sum, o) => sum + o.rejectedCount, 0);

        const duplicateVehicles = acceptedOutcomes.reduce((sum, o) => sum + o.duplicateCount, 0);

        const processed = vehicles.length + rejected + duplicateVehicles;
        const raw = keptOutcomes.length === 0 ? Math.max(counts.raw, processed) : processed;

        const restarted = restartFlag || diagnostics.restartedFromExpiry;
        const effectivePrevPagesDone = restarted ? 0 : prevPagesDone;

        return {
          source,
          status: "complete" as const,
          terminal: true,
          cursor: encodeEngineHostCursor(cursor),
          pagesProcessed: Math.max(0, counts.pagesDone - effectivePrevPagesDone),
          raw,
          processed,
          rejected,
          duplicateVehicles,
          vehicles: [...vehicles],
          yards,
          observedVins,
          errors: [],
          ...(restarted ? { restart: true } : undefined),
          ...(diagnostics.warnings.length > 0
            ? { warnings: [...diagnostics.warnings] }
            : undefined),
          ...(yardIssues.length > 0 ? { yardIssues } : undefined),
          ...(keptYards.length > 0 ? { keptYards } : undefined),
          ...(contactChecks.length > 0 ? { contactChecks } : undefined),
        } satisfies ChunkResponse;
      }),
  });
}
