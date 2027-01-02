import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Option, Result, Schema } from "effect";
import {
  CensusIdentity,
  CensusKeptVehicle,
  CensusKeptYard,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import {
  AutorecyclerOrgGeoRecord,
  IngestionDay,
  KernelUsageEvent,
  WeberbrothersDetailCacheEntry,
  WeberbrothersDetailCacheMap,
} from "./contracts.ts";
import {
  CheckpointDiagnostics,
  type RunDiagnostics,
  serializeRunDiagnostics,
} from "./run-diagnostics.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const HandoffSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  publishedAt: natural,
  terminalCursor: Schema.Unknown,
  pagesProcessed: natural,
  vehiclesProcessed: natural,
  uniqueVehicles: natural,
  duplicateVehicles: natural,
  rejectedVehicles: natural,
  errors: Schema.Array(Schema.String),
  vehicles: Schema.Array(CensusVehicle),
  yards: Schema.Array(CensusYard),
  observedVins: Schema.Array(Schema.NonEmptyString),
});

export type HandoffSnapshot = typeof HandoffSnapshot.Type;

interface HandoffBucketListResult {
  readonly objects: readonly { readonly key: string }[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

interface HandoffBucketObject {
  readonly etag?: string;
  readonly text: () => Effect.Effect<string, unknown, RuntimeContext>;
  readonly arrayBuffer?: () => Effect.Effect<ArrayBuffer, unknown, RuntimeContext>;
}

interface HandoffBucketPutOptions {
  readonly httpMetadata?: { readonly contentType?: string };
  readonly customMetadata?: Record<string, string>;
  readonly onlyIf?: {
    readonly etagMatches?: string;
    readonly etagDoesNotMatch?: string;
  };
}

export interface HandoffBucket {
  readonly put: (
    key: string,
    value: string | Uint8Array,
    options?: HandoffBucketPutOptions,
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
  readonly get: (key: string) => Effect.Effect<HandoffBucketObject | null, unknown, RuntimeContext>;
  readonly delete?: (keys: string | string[]) => Effect.Effect<void, unknown, RuntimeContext>;
  readonly list?: (options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }) => Effect.Effect<HandoffBucketListResult, unknown, RuntimeContext>;
}

export function handoffKey(day: typeof IngestionDay.Type, source: IngestionSource): string {
  return `v1/${day}/${source}.json`;
}

export function parseHandoffPath(
  pathname: string,
): { readonly day: typeof IngestionDay.Type; readonly source: IngestionSource } | null {
  const match = /^\/handoff\/(\d{4}-\d{2}-\d{2})\/([a-z0-9-]+)$/u.exec(pathname);

  if (!match?.[1] || !match[2]) return null;

  const day = Schema.decodeUnknownOption(IngestionDay)(match[1]);
  const source = Schema.decodeUnknownOption(IngestionSource)(match[2]);

  if (Option.isNone(day) || Option.isNone(source)) return null;

  return { day: day.value, source: source.value };
}

export function storeHandoffSnapshot(bucket: HandoffBucket, snapshot: HandoffSnapshot) {
  const body = JSON.stringify(snapshot);
  const digest = createHash("sha256").update(body).digest("hex");
  const key = handoffKey(snapshot.day, snapshot.source);

  return bucket
    .put(key, body, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { digest, runId: snapshot.runId },
    })
    .pipe(Effect.as(digest), Effect.provide(RuntimeContext.phantom));
}

export function readHandoffSnapshot(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
) {
  const key = handoffKey(day, source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return null;

    return yield* object.text();
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

const MAX_TERMINAL_CURSOR_BYTES = 8 * 1024 * 1024;

const TerminalCursorRecord = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  publishedAt: natural,
  terminalCursor: Schema.Unknown,
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
});

export type TerminalCursorRecord = typeof TerminalCursorRecord.Type;

const decodeTerminalCursorRecord = Schema.decodeUnknownOption(TerminalCursorRecord);

export function terminalCursorKey(source: IngestionSource): string {
  return `terminal-cursor/v1/${source}.json`;
}

export function storeTerminalCursor(bucket: HandoffBucket, record: TerminalCursorRecord) {
  const body = JSON.stringify(record);

  if (new TextEncoder().encode(body).byteLength > MAX_TERMINAL_CURSOR_BYTES)
    return Effect.succeed(false);

  return bucket
    .put(terminalCursorKey(record.source), body, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { day: record.day, runId: record.runId },
    })
    .pipe(Effect.as(true), Effect.provide(RuntimeContext.phantom));
}

export type TerminalCursorReadResult =
  | { readonly status: "found"; readonly record: TerminalCursorRecord }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

export function readTerminalCursor(
  bucket: HandoffBucket,
  source: IngestionSource,
): Effect.Effect<TerminalCursorReadResult> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(terminalCursorKey(source));

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();

    if (!text)
      return {
        status: "corrupt",
        reason: "Empty terminal cursor payload",
      } as const;

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        status: "corrupt",
        reason: "Invalid JSON in terminal cursor payload",
      } as const;
    }

    const decoded = decodeTerminalCursorRecord(parsed);

    if (Option.isNone(decoded) || decoded.value.source !== source) {
      return {
        status: "corrupt",
        reason: "Invalid schema or source mismatch in terminal cursor payload",
      } as const;
    }

    return { status: "found", record: decoded.value } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<TerminalCursorReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

const sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const StreamedVehiclePartRef = Schema.Struct({
  key: Schema.NonEmptyString,
  ordinal: natural,
  vehicleCount: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1000)),
  sha256: sha256Hex,
});

export type StreamedVehiclePartRef = typeof StreamedVehiclePartRef.Type;

const VinYardGroup = Schema.Struct({
  locationCode: Schema.NonEmptyString,
  vins: Schema.Array(Schema.NonEmptyString),
});

export type VinYardGroup = typeof VinYardGroup.Type;

const ProgressCheckpointV1 = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
  crawlStartedAt: Schema.optionalKey(natural),
  cursor: Schema.Unknown,
  checkpointState: Schema.optionalKey(Schema.Unknown),
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
  previousTerminalStatePath: Schema.optionalKey(Schema.NonEmptyString),
  pendingPublish: Schema.optionalKey(CensusIdentity),
  crawlCompleted: Schema.optionalKey(Schema.Boolean),
  pagesProcessed: natural,
  raw: natural,
  processed: natural,
  rejected: natural,
  reportedDuplicates: natural,
  yards: Schema.Array(CensusYard),
  keptYards: Schema.optionalKey(Schema.Array(CensusKeptYard)),
  vehicles: Schema.Array(CensusVehicle),
  observed: Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      locationCode: Schema.NonEmptyString,
    }),
  ),
  vehicleParts: Schema.optionalKey(natural),
  consecutiveCooldowns: Schema.optionalKey(natural),
  consecutiveHardDeadlines: Schema.optionalKey(natural),
  expiredRestartUsed: Schema.optionalKey(Schema.Boolean),
  diagnostics: Schema.optionalKey(CheckpointDiagnostics),
});

export type ProgressCheckpointV1 = typeof ProgressCheckpointV1.Type;

const ProgressCheckpointV2 = Schema.Struct({
  version: Schema.Literal(2),
  source: IngestionSource,
  day: IngestionDay,
  crawlStartedAt: Schema.optionalKey(natural),
  cursor: Schema.Unknown,
  checkpointState: Schema.optionalKey(Schema.Unknown),
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
  previousTerminalStatePath: Schema.optionalKey(Schema.NonEmptyString),
  pendingPublish: Schema.optionalKey(CensusIdentity),
  crawlCompleted: Schema.optionalKey(Schema.Boolean),
  staged: Schema.optionalKey(Schema.Boolean),
  pagesProcessed: natural,
  raw: natural,
  processed: natural,
  rejected: natural,
  reportedDuplicates: natural,
  yards: Schema.Array(CensusYard),
  keptYards: Schema.optionalKey(Schema.Array(CensusKeptYard)),
  vehicles: Schema.Array(CensusVehicle),
  observed: Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      locationCode: Schema.NonEmptyString,
    }),
  ),
  streamedParts: Schema.Array(StreamedVehiclePartRef),
  vinYards: Schema.Array(VinYardGroup),
  consecutiveCooldowns: Schema.optionalKey(natural),
  consecutiveHardDeadlines: Schema.optionalKey(natural),
  expiredRestartUsed: Schema.optionalKey(Schema.Boolean),
  diagnostics: Schema.optionalKey(CheckpointDiagnostics),
});

export type ProgressCheckpointV2 = typeof ProgressCheckpointV2.Type;

const ProgressCheckpoint = Schema.Union([ProgressCheckpointV1, ProgressCheckpointV2]);

export type ProgressCheckpoint = typeof ProgressCheckpoint.Type;

const CHECKPOINT_VEHICLE_PART_SIZE = 10_000;
const R2_DELETE_BATCH_SIZE = 1_000;
const ProgressCheckpointVehiclePart = Schema.Array(CensusVehicle);
const isProgressCheckpointVehiclePart = Schema.is(ProgressCheckpointVehiclePart);

const decodeProgressCheckpointVehiclePart = Schema.decodeUnknownOption(
  ProgressCheckpointVehiclePart,
);

const PROGRESS_CHECKPOINT_V1_KEYS = new Set(Object.keys(ProgressCheckpointV1.fields));
const PROGRESS_CHECKPOINT_V2_KEYS = new Set(Object.keys(ProgressCheckpointV2.fields));
const STREAMED_PART_REF_KEYS = new Set(Object.keys(StreamedVehiclePartRef.fields));
const VIN_YARD_GROUP_KEYS = new Set(Object.keys(VinYardGroup.fields));
const CENSUS_YARD_KEYS = new Set(Object.keys(CensusYard.fields));
const KEPT_YARD_KEYS = new Set(Object.keys(CensusKeptYard.fields));
const KEPT_VEHICLE_KEYS = new Set(Object.keys(CensusKeptVehicle.fields));
const CENSUS_VEHICLE_KEYS = new Set(Object.keys(CensusVehicle.fields));
const OBSERVED_KEYS = new Set(["vin", "locationCode"]);
const CHECKPOINT_DIAGNOSTICS_KEYS = new Set(Object.keys(CheckpointDiagnostics.fields));
const YARD_ISSUE_KEYS = new Set(["code", "disposition", "reason"]);
const DEFERRAL_DIAGNOSTIC_KEYS = new Set(["status", "retryAfter", "elapsedMs", "kind", "message"]);

type StrictCheckpointRecord =
  | ProgressCheckpointV1
  | ProgressCheckpointV2
  | StreamedVehiclePartRef
  | VinYardGroup
  | typeof CensusYard.Type
  | typeof CensusKeptYard.Type
  | typeof CensusKeptVehicle.Type
  | typeof CensusVehicle.Type
  | ProgressCheckpoint["observed"][number]
  | CheckpointDiagnostics
  | CheckpointDiagnostics["yardIssues"][number]
  | NonNullable<CheckpointDiagnostics["deferrals"]>[number];

function hasExcessKeys(value: StrictCheckpointRecord, allowed: ReadonlySet<string>): boolean {
  for (const key in value) {
    if (!allowed.has(key)) return true;
  }

  return false;
}

function hasValidSharedStrictFields(value: ProgressCheckpointV1 | ProgressCheckpointV2): boolean {
  for (const yard of value.yards) {
    if (hasExcessKeys(yard, CENSUS_YARD_KEYS)) return false;
  }

  if (value.keptYards !== undefined) {
    for (const keptYard of value.keptYards) {
      if (hasExcessKeys(keptYard, KEPT_YARD_KEYS)) return false;

      for (const keptVehicle of keptYard.vehicles) {
        if (hasExcessKeys(keptVehicle, KEPT_VEHICLE_KEYS)) return false;
      }
    }
  }

  for (const vehicle of value.vehicles) {
    if (hasExcessKeys(vehicle, CENSUS_VEHICLE_KEYS)) return false;
  }

  for (const row of value.observed) {
    if (hasExcessKeys(row, OBSERVED_KEYS)) return false;
  }

  if (value.diagnostics !== undefined) {
    if (hasExcessKeys(value.diagnostics, CHECKPOINT_DIAGNOSTICS_KEYS)) return false;

    for (const issue of value.diagnostics.yardIssues) {
      if (hasExcessKeys(issue, YARD_ISSUE_KEYS)) return false;
    }

    if (value.diagnostics.deferrals !== undefined) {
      for (const deferral of value.diagnostics.deferrals) {
        if (hasExcessKeys(deferral, DEFERRAL_DIAGNOSTIC_KEYS)) return false;
      }
    }
  }

  return true;
}

function isStrictProgressCheckpointV1(value: unknown): value is ProgressCheckpointV1 {
  if (!isProgressCheckpointV1(value) || hasExcessKeys(value, PROGRESS_CHECKPOINT_V1_KEYS))
    return false;

  return hasValidSharedStrictFields(value);
}

function isStrictProgressCheckpointV2(value: unknown): value is ProgressCheckpointV2 {
  if (!isProgressCheckpointV2(value) || hasExcessKeys(value, PROGRESS_CHECKPOINT_V2_KEYS))
    return false;

  for (const part of value.streamedParts) {
    if (hasExcessKeys(part, STREAMED_PART_REF_KEYS)) return false;
  }

  for (const group of value.vinYards) {
    if (hasExcessKeys(group, VIN_YARD_GROUP_KEYS)) return false;
  }

  return hasValidSharedStrictFields(value);
}

function isStrictVehiclePart(value: unknown): value is readonly CensusVehicle[] {
  if (!isProgressCheckpointVehiclePart(value)) return false;

  for (const vehicle of value) {
    if (hasExcessKeys(vehicle, CENSUS_VEHICLE_KEYS)) return false;
  }

  return true;
}

function progressCheckpointKey(day: typeof IngestionDay.Type, source: string): string {
  return `progress/v2/${day}/${source}.json`;
}

function progressCheckpointPartKey(
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  partIndex: number,
): string {
  return `progress/v2/${day}/${source}.part-${partIndex}.json`;
}

function progressCheckpointPartsPrefix(
  day: typeof IngestionDay.Type,
  source: IngestionSource,
): string {
  return `progress/v2/${day}/${source}/parts/`;
}

export function progressStreamedPartKey(params: {
  readonly day: typeof IngestionDay.Type;
  readonly source: IngestionSource;
  readonly runId: string;
  readonly ordinal: number;
  readonly sha256: string;
}): string {
  const safeRunId = sanitizeRunIdSegment(params.runId);
  const hashPrefix = params.sha256.slice(0, 16);

  return `${progressCheckpointPartsPrefix(params.day, params.source)}${safeRunId}-${params.ordinal}-${hashPrefix}.json`;
}

export function storeStreamedVehiclePart(
  bucket: HandoffBucket,
  key: string,
  vehicles: readonly CensusVehicle[],
) {
  return bucket
    .put(key, JSON.stringify(vehicles), {
      httpMetadata: { contentType: "application/json" },
    })
    .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

export type StreamedPartReadResult =
  | { readonly status: "found"; readonly vehicles: readonly CensusVehicle[] }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

export function readStreamedVehiclePart(
  bucket: HandoffBucket,
  key: string,
): Effect.Effect<StreamedPartReadResult> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();

    if (!text)
      return {
        status: "corrupt",
        reason: "Empty streamed vehicle part payload",
      } as const;

    const parsed = parseProgressCheckpointPart(text);

    if (parsed === null)
      return {
        status: "corrupt",
        reason: "Invalid JSON or schema in streamed vehicle part payload",
      } as const;

    return {
      status: "found",
      vehicles: parsed,
    } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<StreamedPartReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

export function deleteBucketKeys(bucket: HandoffBucket, keys: readonly string[]) {
  const unique = [...new Set(keys)].filter((key) => key.length > 0);

  if (unique.length === 0) return Effect.void;

  return Effect.gen(function* () {
    if (bucket.delete) {
      for (let offset = 0; offset < unique.length; offset += R2_DELETE_BATCH_SIZE) {
        const batch = unique.slice(offset, offset + R2_DELETE_BATCH_SIZE);

        yield* bucket.delete(batch);
      }

      return;
    }

    for (const key of unique) {
      yield* bucket.put(key, "", { httpMetadata: { contentType: "application/json" } });
    }
  }).pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

export function storeProgressCheckpoint(
  bucket: HandoffBucket,
  checkpoint: ProgressCheckpoint,
  partSize = CHECKPOINT_VEHICLE_PART_SIZE,
  checkpointScope?: string,
) {
  const key = progressCheckpointKey(checkpoint.day, checkpointScope ?? checkpoint.source);

  return Effect.gen(function* () {
    if (checkpoint.version === 2) {
      yield* bucket.put(key, JSON.stringify(checkpoint), {
        httpMetadata: { contentType: "application/json" },
      });

      return;
    }

    if (checkpoint.vehicles.length <= partSize) {
      yield* bucket.put(key, JSON.stringify(checkpoint), {
        httpMetadata: { contentType: "application/json" },
      });

      return;
    }

    const partCount = Math.ceil(checkpoint.vehicles.length / partSize);

    for (let index = 0; index < partCount; index += 1) {
      const slice = checkpoint.vehicles.slice(index * partSize, (index + 1) * partSize);

      yield* bucket.put(
        progressCheckpointPartKey(checkpoint.day, checkpoint.source, index),
        JSON.stringify(slice),
        { httpMetadata: { contentType: "application/json" } },
      );
    }

    const manifest: ProgressCheckpointV1 = {
      ...checkpoint,
      vehicles: [],
      vehicleParts: partCount,
    };

    yield* bucket.put(key, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
    });
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export interface ClearProgressCheckpointOptions {
  readonly keepParts?: boolean;
  readonly extraPartKeys?: readonly string[];
  readonly extraCleanupPrefixes?: readonly string[];
  readonly preserveCheckpointStatePaths?: readonly string[];
  readonly checkpointScope?: string;
}

const CarriedEngineCursorSchema = Schema.Struct({
  __unifiedEngine: Schema.Literal(1),
  envelope: Schema.Struct({
    source: IngestionSource,
    day: IngestionDay,
    runId: Schema.NonEmptyString,
    cursorKey: Schema.NonEmptyString,
  }),
});

const decodeCarriedEngineCursor = Schema.decodeUnknownOption(CarriedEngineCursorSchema);

const SAFE_ENGINE_PARTS_PREFIX_RE =
  /^engine-parts\/\d{4}-\d{2}-\d{2}\/[a-z0-9_-]+\/[A-Za-z0-9._-]+\/$/u;

function isSafeEnginePartsPrefixForSource(prefix: string, source: IngestionSource): boolean {
  if (!SAFE_ENGINE_PARTS_PREFIX_RE.test(prefix) || prefix.includes("..")) return false;

  const segments = prefix.split("/");

  return segments[2] === source;
}

function extractEarlierEngineCleanupPrefix(
  cursor: ProgressCheckpoint["cursor"],
  day: typeof IngestionDay.Type,
  source: IngestionSource,
): { readonly prefix: string; readonly cursorR2Key: string | null } | null {
  const decoded = decodeCarriedEngineCursor(cursor);

  if (Option.isNone(decoded)) return null;

  const { envelope } = decoded.value;

  if (envelope.source !== source || envelope.day === day) return null;

  const prefix = `engine-parts/${envelope.day}/${source}/${envelope.runId}/`;

  if (!isSafeEnginePartsPrefixForSource(prefix, source)) return null;

  const cursorR2Key = envelope.cursorKey.startsWith("engine-progress/v1/")
    ? `engine-parts/${envelope.cursorKey.slice("engine-progress/v1/".length)}`
    : envelope.cursorKey.startsWith("engine-parts/")
      ? envelope.cursorKey
      : null;

  return { prefix, cursorR2Key };
}

export function clearProgressCheckpoint(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  options?: ClearProgressCheckpointOptions,
) {
  const key = progressCheckpointKey(day, options?.checkpointScope ?? source);

  return Effect.gen(function* () {
    const keysToDelete: string[] = [];
    const extraEnginePrefixes = new Set<string>();
    const preservedStatePaths = new Set(options?.preserveCheckpointStatePaths ?? []);

    if (!options?.keepParts) {
      const existing = yield* bucket.get(key).pipe(Effect.catchCause(() => Effect.succeed(null)));

      if (existing) {
        const text = yield* existing.text().pipe(Effect.catchCause(() => Effect.succeed("")));

        if (text) {
          const manifest = parseProgressCheckpoint(text);

          if (manifest?.version === 2) {
            for (const part of manifest.streamedParts) keysToDelete.push(part.key);
          } else if (manifest?.version === 1 && (manifest.vehicleParts ?? 0) > 0) {
            const count = manifest.vehicleParts ?? 0;

            for (let index = 0; index < count; index += 1) {
              keysToDelete.push(progressCheckpointPartKey(day, source, index));
            }
          }

          if (
            manifest?.checkpointStatePath !== undefined &&
            isR2CheckpointStatePath(manifest.checkpointStatePath) &&
            !preservedStatePaths.has(manifest.checkpointStatePath)
          ) {
            keysToDelete.push(manifest.checkpointStatePath);
          }

          const carriedEngine = manifest
            ? extractEarlierEngineCleanupPrefix(manifest.cursor, day, source)
            : null;

          if (carriedEngine !== null) {
            extraEnginePrefixes.add(carriedEngine.prefix);

            if (carriedEngine.cursorR2Key !== null) {
              keysToDelete.push(carriedEngine.cursorR2Key);
            }
          }
        }
      }

      if (options?.extraPartKeys) {
        for (const extraKey of options.extraPartKeys) {
          if (!preservedStatePaths.has(extraKey)) keysToDelete.push(extraKey);
        }
      }

      if (options?.extraCleanupPrefixes) {
        for (const extraPrefix of options.extraCleanupPrefixes) {
          if (isSafeEnginePartsPrefixForSource(extraPrefix, source)) {
            extraEnginePrefixes.add(extraPrefix);
          }
        }
      }

      if (bucket.list && options?.checkpointScope === undefined) {
        const prefixes = [
          progressCheckpointPartsPrefix(day, source),
          `engine-parts/${day}/${source}/`,
          ...extraEnginePrefixes,
        ];

        for (const prefix of prefixes) {
          let listCursor: string | undefined = undefined;

          while (true) {
            const listing: HandoffBucketListResult | null = yield* bucket
              .list(listCursor !== undefined ? { prefix, cursor: listCursor } : { prefix })
              .pipe(Effect.catchCause(() => Effect.succeed(null)));

            if (!listing) break;

            for (const obj of listing.objects) keysToDelete.push(obj.key);

            if (!listing.truncated || listing.cursor === undefined) break;

            listCursor = listing.cursor;
          }
        }
      }
    }

    if (bucket.delete) {
      yield* bucket.delete(key);
    } else {
      yield* bucket.put(key, "", { httpMetadata: { contentType: "application/json" } });
    }

    if (keysToDelete.length > 0) {
      yield* deleteBucketKeys(bucket, keysToDelete);
    }
  }).pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

const isProgressCheckpointV1 = Schema.is(ProgressCheckpointV1);
const isProgressCheckpointV2 = Schema.is(ProgressCheckpointV2);
const decodeProgressCheckpoint = Schema.decodeUnknownOption(ProgressCheckpoint);

function parseProgressCheckpoint(text: string): ProgressCheckpoint | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  // Validate in place without deep-cloning 60k+ vehicle objects on Worker resume,
  // while falling back to decoding when excess properties need stripping.
  if (isStrictProgressCheckpointV2(parsed)) return parsed;

  if (isStrictProgressCheckpointV1(parsed)) return parsed;

  return Option.getOrNull(decodeProgressCheckpoint(parsed));
}

function parseProgressCheckpointPart(text: string): readonly CensusVehicle[] | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (isStrictVehiclePart(parsed)) return parsed;

  return Option.getOrNull(decodeProgressCheckpointVehiclePart(parsed));
}

export type ProgressCheckpointReadResult =
  | { readonly status: "found"; readonly checkpoint: ProgressCheckpoint }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

export type ProgressCheckpointInspection =
  | { readonly status: "absent" }
  | {
      readonly status: "present";
      readonly pendingPublishRunId: string | null;
    }
  | { readonly status: "unreadable"; readonly reason: string };

/**
 * Inspects only the R2 manifest at `progress/v2/{day}/{source}.json` without
 * loading vehicle part payloads. Fails closed (`status: "unreadable"`) on any
 * R2 read error, malformed JSON, schema mismatch, or source/day identity
 * mismatch so callers never delete staging rows whose checkpoint status is
 * unknown.
 */
export function inspectProgressCheckpoint(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: string,
): Effect.Effect<ProgressCheckpointInspection> {
  const key = progressCheckpointKey(day, source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return { status: "absent" } as const;

    const text = yield* object.text();

    // `clearProgressCheckpoint` writes an empty string when `bucket.delete` is unavailable.
    if (!text) return { status: "absent" } as const;

    const manifest = parseProgressCheckpoint(text);

    if (!manifest)
      return {
        status: "unreadable",
        reason: "Invalid JSON or schema in progress checkpoint manifest",
      } as const;

    if (manifest.source !== source || manifest.day !== day)
      return {
        status: "unreadable",
        reason: "Progress checkpoint manifest identity mismatch",
      } as const;

    return {
      status: "present",
      pendingPublishRunId: manifest.pendingPublish?.runId ?? null,
    } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<ProgressCheckpointInspection> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "unreadable",
            reason: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

export function readProgressCheckpoint(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  checkpointScope?: string,
): Effect.Effect<ProgressCheckpointReadResult> {
  const key = progressCheckpointKey(day, checkpointScope ?? source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();

    if (!text) return { status: "missing" } as const;

    const manifest = parseProgressCheckpoint(text);

    if (!manifest)
      return {
        status: "corrupt",
        reason: "Invalid JSON or schema in progress checkpoint manifest",
      } as const;

    // Version 2 manifests reference immutable R2 vehicle parts loaded lazily at staging.
    if (manifest.version === 2) return { status: "found", checkpoint: manifest } as const;

    const partCount = manifest.vehicleParts ?? 0;

    if (partCount === 0) return { status: "found", checkpoint: manifest } as const;

    const vehicles: CensusVehicle[] = [...manifest.vehicles];

    for (let index = 0; index < partCount; index += 1) {
      const partObj = yield* bucket.get(progressCheckpointPartKey(day, source, index));

      if (!partObj)
        return {
          status: "corrupt",
          reason: `Missing legacy progress checkpoint part ${index}`,
        } as const;

      const partText = yield* partObj.text();

      if (!partText)
        return {
          status: "corrupt",
          reason: `Empty legacy progress checkpoint part ${index}`,
        } as const;

      const partVehicles = parseProgressCheckpointPart(partText);

      if (!partVehicles)
        return {
          status: "corrupt",
          reason: `Invalid JSON or schema in legacy progress checkpoint part ${index}`,
        } as const;

      for (const vehicle of partVehicles) vehicles.push(vehicle);
    }

    return {
      status: "found",
      checkpoint: {
        ...manifest,
        vehicles,
      } satisfies ProgressCheckpointV1,
    } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<ProgressCheckpointReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

function sanitizeRunIdSegment(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128);
}

export function diagnosticsLatestKey(
  day: typeof IngestionDay.Type,
  source: IngestionSource,
): string {
  return `diagnostics/v1/${day}/${source}.json`;
}

export function diagnosticsRunKey(
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  runId: string,
): string {
  return `diagnostics/v1/${day}/${source}/${sanitizeRunIdSegment(runId)}.json`;
}

export function parseDiagnosticsPath(pathname: string): {
  readonly day: typeof IngestionDay.Type;
  readonly source: IngestionSource;
  readonly runId?: string;
} | null {
  const match = /^\/diagnostics\/(\d{4}-\d{2}-\d{2})\/([a-z0-9-]+)(?:\/([A-Za-z0-9._-]+))?$/u.exec(
    pathname,
  );

  if (!match?.[1] || !match[2]) return null;

  const day = Schema.decodeUnknownOption(IngestionDay)(match[1]);
  const source = Schema.decodeUnknownOption(IngestionSource)(match[2]);

  if (Option.isNone(day) || Option.isNone(source)) return null;

  return match[3]
    ? { day: day.value, source: source.value, runId: match[3] }
    : { day: day.value, source: source.value };
}

export function storeRunDiagnostics(
  bucket: HandoffBucket,
  record: RunDiagnostics,
  options?: { readonly updateLatest?: boolean },
) {
  const body = serializeRunDiagnostics(record);
  const runKey = diagnosticsRunKey(record.day, record.source, record.runId);
  const latestKey = diagnosticsLatestKey(record.day, record.source);

  const putOptions = {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { runId: record.runId, outcome: record.outcome },
  };

  return Effect.gen(function* () {
    yield* bucket.put(runKey, body, putOptions);

    if (options?.updateLatest !== false) {
      yield* bucket.put(latestKey, body, putOptions);
    }
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export function readRunDiagnostics(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  runId?: string,
) {
  const key =
    runId !== undefined ? diagnosticsRunKey(day, source, runId) : diagnosticsLatestKey(day, source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return null;

    return yield* object.text();
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export const R2_EPHEMERAL_CHECKPOINT_STATE_PREFIX = "checkpoint-state/v1/";
export const R2_TERMINAL_CHECKPOINT_STATE_PREFIX = "terminal-checkpoint-state/v1/";

const R2_EPHEMERAL_CHECKPOINT_STATE_RE =
  /^checkpoint-state\/v1\/[a-z0-9-]+\/(?!\.\.?\/)[A-Za-z0-9._-]+(?::[a-z0-9-]+)?\/[A-Za-z0-9._-]+\.json\.gz$/u;

const R2_TERMINAL_CHECKPOINT_STATE_RE =
  /^terminal-checkpoint-state\/v1\/[a-z0-9-]+(?::[a-z0-9-]+)?\/(?!\.\.?\/)[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.json\.gz$/u;

export function isR2EphemeralCheckpointStatePath(path: string): boolean {
  return R2_EPHEMERAL_CHECKPOINT_STATE_RE.test(path);
}

export function isR2TerminalCheckpointStatePath(path: string): boolean {
  return R2_TERMINAL_CHECKPOINT_STATE_RE.test(path);
}

export function isR2CheckpointStatePath(path: string): boolean {
  return isR2EphemeralCheckpointStatePath(path) || isR2TerminalCheckpointStatePath(path);
}

export function storeCheckpointState(bucket: HandoffBucket, path: string, packed: string) {
  return bucket
    .put(path, packed, {
      httpMetadata: { contentType: "text/plain" },
    })
    .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

export type CheckpointStateReadResult =
  | { readonly status: "found"; readonly packed: string }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

const PACKED_CHECKPOINT_STATE_PREFIX = "gzip:";

function validatePackedCheckpointState(text: string): CheckpointStateReadResult {
  if (text.length === 0) {
    return { status: "corrupt", reason: "Empty checkpoint state payload" };
  }

  if (text.startsWith(PACKED_CHECKPOINT_STATE_PREFIX)) {
    if (text.length <= PACKED_CHECKPOINT_STATE_PREFIX.length) {
      return { status: "corrupt", reason: "Truncated gzip checkpoint state payload" };
    }

    return { status: "found", packed: text };
  }

  try {
    JSON.parse(text);

    return { status: "found", packed: text };
  } catch {
    return {
      status: "corrupt",
      reason: "Invalid checkpoint state payload (expected gzip: prefix or valid JSON)",
    };
  }
}

export function readCheckpointState(
  bucket: HandoffBucket,
  path: string,
): Effect.Effect<CheckpointStateReadResult> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(path);

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();

    return validatePackedCheckpointState(text);
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<CheckpointStateReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

const MAX_CONDITIONAL_PUT_ATTEMPTS = 5;

function conditionalPutOptions(
  existing: HandoffBucketObject | null,
  contentType: string,
): HandoffBucketPutOptions {
  if (existing === null) {
    return {
      httpMetadata: { contentType },
      onlyIf: { etagDoesNotMatch: "*" },
    };
  }

  if (existing.etag !== undefined && existing.etag.length > 0) {
    return {
      httpMetadata: { contentType },
      onlyIf: { etagMatches: existing.etag },
    };
  }

  return { httpMetadata: { contentType } };
}

const KernelUsageLedger = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  month: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}$/u)),
  entries: Schema.Array(KernelUsageEvent),
});

const decodeKernelUsageLedger = Schema.decodeUnknownOption(KernelUsageLedger);

export function kernelUsageMonth(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 7);
}

const EMPTY_KERNEL_USAGE: readonly KernelUsageEvent[] = [];

/** R2 takes about one write a second to one object and refuses the rest with
 * HTTP 429. URG's ledger is written before and after each chunk, so one chunk's
 * last write and the next one's first can be milliseconds apart. */
const REFUSED_PUT_WAIT = "1100 millis" as const;
const MAX_REFUSED_PUTS = 3;

export function kernelUsageKey(source: IngestionSource, month: string): string {
  return `kernel-usage/v1/${source}/${month}.json`;
}

export type KernelUsageLedgerReadResult =
  | { readonly status: "found"; readonly entries: readonly KernelUsageEvent[] }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

type ParsedKernelUsageLedger =
  | { readonly ok: true; readonly entries: readonly KernelUsageEvent[] }
  | { readonly ok: false; readonly reason: string };

function parseKernelUsageLedger(
  text: string,
  source: IngestionSource,
  month: string,
): ParsedKernelUsageLedger {
  if (!text.trim()) {
    return { ok: false, reason: "Empty Kernel usage ledger payload" };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "Invalid JSON in Kernel usage ledger payload" };
  }

  const decoded = decodeKernelUsageLedger(parsed);

  if (Option.isNone(decoded)) {
    return { ok: false, reason: "Invalid schema in Kernel usage ledger payload" };
  }

  if (decoded.value.source !== source || decoded.value.month !== month) {
    return {
      ok: false,
      reason: `Kernel usage ledger source/month mismatch (expected ${source}/${month}, got ${decoded.value.source}/${decoded.value.month})`,
    };
  }

  return { ok: true, entries: decoded.value.entries };
}

export function readKernelUsageEntries(
  bucket: HandoffBucket,
  source: IngestionSource,
  month: string,
): Effect.Effect<KernelUsageLedgerReadResult> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(kernelUsageKey(source, month));

    if (!object) return { status: "missing" } as const;

    const text = yield* object.text();
    const parsed = parseKernelUsageLedger(text, source, month);

    if (!parsed.ok) {
      return { status: "corrupt", reason: parsed.reason } as const;
    }

    return { status: "found", entries: parsed.entries } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<KernelUsageLedgerReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

export function mergeKernelUsageEntries(
  bucket: HandoffBucket,
  source: IngestionSource,
  month: string,
  incoming: readonly KernelUsageEvent[],
): Effect.Effect<readonly KernelUsageEvent[], unknown> {
  const key = kernelUsageKey(source, month);

  return Effect.gen(function* () {
    if (incoming.length === 0) return EMPTY_KERNEL_USAGE;

    let refusedPuts = 0;

    for (let attempt = 1; attempt <= MAX_CONDITIONAL_PUT_ATTEMPTS + refusedPuts; attempt += 1) {
      const existingObj = yield* bucket.get(key);

      let existing: readonly KernelUsageEvent[] = EMPTY_KERNEL_USAGE;

      if (existingObj !== null) {
        const parsed = parseKernelUsageLedger(yield* existingObj.text(), source, month);

        if (!parsed.ok) {
          return yield* Effect.fail(
            new Error(
              `Refusing to overwrite unreadable Kernel usage ledger ${key}: ${parsed.reason}.`,
            ),
          );
        }

        existing = parsed.entries;
      }

      const byId = new Map<string, KernelUsageEvent>(existing.map((entry) => [entry.id, entry]));

      for (const entry of incoming) {
        const prior = byId.get(entry.id);

        if (!prior) {
          byId.set(entry.id, entry);
          continue;
        }

        byId.set(entry.id, {
          ...prior,
          ...entry,
          endedAt: entry.endedAt ?? prior.endedAt,
        });
      }

      const merged = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
      const putOptions = conditionalPutOptions(existingObj, "application/json");

      const put = yield* bucket
        .put(
          key,
          JSON.stringify({
            version: 1,
            source,
            month,
            entries: merged,
          }),
          putOptions,
        )
        .pipe(Effect.result);

      if (Result.isFailure(put)) {
        if (refusedPuts >= MAX_REFUSED_PUTS) return yield* Effect.fail(put.failure);

        // Read again after the wait: the refused write may still have landed.
        refusedPuts += 1;
        yield* Effect.sleep(REFUSED_PUT_WAIT);
        continue;
      }

      // Cloudflare R2 returns `null` when an `onlyIf` precondition fails.
      if (putOptions.onlyIf === undefined || put.success !== null) return merged;
    }

    return yield* Effect.fail(
      new Error(
        `Concurrent R2 conditional PUT retries exhausted for ${key} after ${MAX_CONDITIONAL_PUT_ATTEMPTS} attempts.`,
      ),
    );
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export const AUTORECYCLER_ORG_GEO_KEY = "autorecycler-org-geo/v1/orgs.json";

const AutorecyclerOrgGeoStoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  updatedAt: natural,
  orgs: Schema.Array(AutorecyclerOrgGeoRecord),
});

const decodeAutorecyclerOrgGeoStore = Schema.decodeUnknownOption(AutorecyclerOrgGeoStoreSchema);
const EMPTY_AUTORECYCLER_ORGS: readonly AutorecyclerOrgGeoRecord[] = [];

function parseAutorecyclerOrgGeoStore(text: string): readonly AutorecyclerOrgGeoRecord[] {
  if (!text) return EMPTY_AUTORECYCLER_ORGS;

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return EMPTY_AUTORECYCLER_ORGS;
  }

  const decoded = decodeAutorecyclerOrgGeoStore(parsed);

  return Option.isSome(decoded) ? decoded.value.orgs : EMPTY_AUTORECYCLER_ORGS;
}

export function readAutorecyclerOrgGeos(bucket: HandoffBucket) {
  return Effect.gen(function* () {
    const object = yield* bucket.get(AUTORECYCLER_ORG_GEO_KEY);

    if (!object) return EMPTY_AUTORECYCLER_ORGS;

    return parseAutorecyclerOrgGeoStore(yield* object.text());
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export function mergeAutorecyclerOrgGeos(
  bucket: HandoffBucket,
  updates: readonly AutorecyclerOrgGeoRecord[],
  nowMs = Date.now(),
): Effect.Effect<readonly AutorecyclerOrgGeoRecord[], unknown> {
  return Effect.gen(function* () {
    if (updates.length === 0) return EMPTY_AUTORECYCLER_ORGS;

    for (let attempt = 1; attempt <= MAX_CONDITIONAL_PUT_ATTEMPTS; attempt += 1) {
      const existingObj = yield* bucket.get(AUTORECYCLER_ORG_GEO_KEY);

      const existing = existingObj
        ? parseAutorecyclerOrgGeoStore(yield* existingObj.text())
        : EMPTY_AUTORECYCLER_ORGS;

      const byOrg = new Map<string, AutorecyclerOrgGeoRecord>(
        existing.map((org) => [org.orgLookup, org]),
      );

      for (const update of updates) {
        byOrg.set(update.orgLookup, update);
      }

      const merged = [...byOrg.values()].sort((a, b) => a.orgLookup.localeCompare(b.orgLookup));
      const putOptions = conditionalPutOptions(existingObj, "application/json");

      const written = yield* bucket.put(
        AUTORECYCLER_ORG_GEO_KEY,
        JSON.stringify({
          version: 1,
          updatedAt: nowMs,
          orgs: merged,
        }),
        putOptions,
      );

      if (putOptions.onlyIf === undefined || written !== null) return merged;
    }

    return yield* Effect.fail(
      new Error(
        `Concurrent R2 conditional PUT retries exhausted for ${AUTORECYCLER_ORG_GEO_KEY} after ${MAX_CONDITIONAL_PUT_ATTEMPTS} attempts.`,
      ),
    );
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export const WEBERBROTHERS_DETAIL_CACHE_KEY = "weberbrothers-detail-cache/v1/cache.json.gz";
const MAX_WEBERBROTHERS_CACHE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const EMPTY_WEBERBROTHERS_CACHE: WeberbrothersDetailCacheMap = {};

const WeberbrothersDetailCacheDocumentSchema = Schema.Struct({
  version: Schema.Literal(1),
  updatedAt: natural,
  entries: WeberbrothersDetailCacheMap,
});

const decodeWeberbrothersDetailCacheDocument = Schema.decodeUnknownOption(
  WeberbrothersDetailCacheDocumentSchema,
);

export type WeberbrothersDetailCacheReadResult =
  | { readonly status: "found"; readonly entries: WeberbrothersDetailCacheMap }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly reason: string }
  | { readonly status: "read_error"; readonly message: string };

type ParsedWeberbrothersDetailCache =
  | { readonly ok: true; readonly entries: Record<string, WeberbrothersDetailCacheEntry> }
  | { readonly ok: false; readonly reason: string };

function parseWeberbrothersDetailCacheBytes(
  raw: Uint8Array,
  nowMs: number,
): ParsedWeberbrothersDetailCache {
  if (raw.byteLength === 0) {
    return { ok: false, reason: "Empty Weber Brothers detail cache payload" };
  }

  let parsed: unknown;

  try {
    const json = gunzipSync(raw, {
      maxOutputLength: MAX_WEBERBROTHERS_CACHE_UNCOMPRESSED_BYTES,
    }).toString("utf8");

    parsed = JSON.parse(json);
  } catch {
    return { ok: false, reason: "Failed to gunzip or parse JSON in Weber Brothers detail cache" };
  }

  const decoded = decodeWeberbrothersDetailCacheDocument(parsed);

  if (Option.isNone(decoded)) {
    return { ok: false, reason: "Invalid schema in Weber Brothers detail cache payload" };
  }

  const entries: Array<[string, WeberbrothersDetailCacheEntry]> = [];

  for (const [postId, entry] of Object.entries(decoded.value.entries)) {
    if (entry.expiresAt > nowMs) {
      entries.push([postId, entry]);
    }
  }

  return { ok: true, entries: Object.fromEntries(entries) };
}

function readObjectBytes(object: HandoffBucketObject) {
  return Effect.gen(function* () {
    if (object.arrayBuffer) {
      return new Uint8Array(yield* object.arrayBuffer());
    }

    const text = yield* object.text();

    return new TextEncoder().encode(text);
  });
}

export function readWeberbrothersDetailCache(
  bucket: HandoffBucket,
  nowMs = Date.now(),
): Effect.Effect<WeberbrothersDetailCacheReadResult> {
  return Effect.gen(function* () {
    const object = yield* bucket.get(WEBERBROTHERS_DETAIL_CACHE_KEY);

    if (!object) return { status: "missing" } as const;

    const bytes = yield* readObjectBytes(object);
    const parsed = parseWeberbrothersDetailCacheBytes(bytes, nowMs);

    if (!parsed.ok) {
      return { status: "corrupt", reason: parsed.reason } as const;
    }

    return { status: "found", entries: parsed.entries } as const;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause): Effect.Effect<WeberbrothersDetailCacheReadResult> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            status: "read_error",
            message: Cause.pretty(cause).slice(0, 500),
          }),
    ),
  );
}

export function mergeWeberbrothersDetailCache(
  bucket: HandoffBucket,
  updates: WeberbrothersDetailCacheMap,
  nowMs = Date.now(),
): Effect.Effect<WeberbrothersDetailCacheMap, unknown> {
  return Effect.gen(function* () {
    const validUpdates: Array<[string, WeberbrothersDetailCacheEntry]> = [];

    for (const [postId, entry] of Object.entries(updates)) {
      if (entry.expiresAt > nowMs) {
        validUpdates.push([postId, entry]);
      }
    }

    if (validUpdates.length === 0) return EMPTY_WEBERBROTHERS_CACHE;

    for (let attempt = 1; attempt <= MAX_CONDITIONAL_PUT_ATTEMPTS; attempt += 1) {
      const existingObj = yield* bucket.get(WEBERBROTHERS_DETAIL_CACHE_KEY);

      let merged: Record<string, WeberbrothersDetailCacheEntry> = {};

      if (existingObj !== null) {
        const parsed = parseWeberbrothersDetailCacheBytes(
          yield* readObjectBytes(existingObj),
          nowMs,
        );

        if (!parsed.ok) {
          return yield* Effect.fail(
            new Error(
              `Refusing to overwrite corrupt Weber Brothers detail cache ${WEBERBROTHERS_DETAIL_CACHE_KEY}: ${parsed.reason}.`,
            ),
          );
        }

        merged = parsed.entries;
      }

      for (const [postId, entry] of validUpdates) {
        merged[postId] = entry;
      }

      const payload = gzipSync(
        Buffer.from(
          JSON.stringify({
            version: 1,
            updatedAt: nowMs,
            entries: merged,
          }),
          "utf8",
        ),
      );

      const putOptions = conditionalPutOptions(existingObj, "application/gzip");

      const written = yield* bucket.put(
        WEBERBROTHERS_DETAIL_CACHE_KEY,
        new Uint8Array(payload),
        putOptions,
      );

      if (putOptions.onlyIf === undefined || written !== null) return merged;
    }

    return yield* Effect.fail(
      new Error(
        `Concurrent R2 conditional PUT retries exhausted for ${WEBERBROTHERS_DETAIL_CACHE_KEY} after ${MAX_CONDITIONAL_PUT_ATTEMPTS} attempts.`,
      ),
    );
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export const URGIIS_CENSUS_SEEDS_PREFIX = "urgiis-census-seeds/v1/";
const PACKED_SNAPSHOT_GZIP_PREFIX = "snapshot-gzip-v1:";

export function readUrgiisCensusSeeds(bucket: HandoffBucket, tenantCode?: string) {
  return Effect.gen(function* () {
    const seeds: Record<string, string> = {};

    if (!bucket.list) return seeds;

    const listPrefix = tenantCode
      ? `${URGIIS_CENSUS_SEEDS_PREFIX}${tenantCode}`
      : URGIIS_CENSUS_SEEDS_PREFIX;

    const matchesTenant = (key: string) =>
      tenantCode === undefined
        ? key.startsWith(URGIIS_CENSUS_SEEDS_PREFIX)
        : key.startsWith(`${URGIIS_CENSUS_SEEDS_PREFIX}${tenantCode}/`) ||
          key.startsWith(`${URGIIS_CENSUS_SEEDS_PREFIX}${tenantCode}.`);

    let listCursor: string | undefined = undefined;
    const keys: string[] = [];

    while (true) {
      const listing: HandoffBucketListResult = yield* bucket.list(
        listCursor !== undefined
          ? { prefix: listPrefix, cursor: listCursor }
          : { prefix: listPrefix },
      );

      for (const obj of listing.objects) {
        if (matchesTenant(obj.key)) {
          keys.push(obj.key);
        }
      }

      if (!listing.truncated || listing.cursor === undefined) break;

      listCursor = listing.cursor;
    }

    for (const key of keys) {
      const object = yield* bucket.get(key);

      if (!object) continue;

      const bytes = yield* readObjectBytes(object);

      if (bytes.byteLength === 0) continue;

      seeds[key] = PACKED_SNAPSHOT_GZIP_PREFIX + Buffer.from(bytes).toString("base64");
    }

    return seeds;
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

const YardDropFlagEntrySchema = Schema.Struct({
  flaggedDays: Schema.NonEmptyArray(IngestionDay),
  priorAccepted: natural,
  observedCount: natural,
  flaggedAt: natural,
});

export type YardDropFlagEntry = typeof YardDropFlagEntrySchema.Type;

const YardDropGuardStateSchema = Schema.Record(Schema.NonEmptyString, YardDropFlagEntrySchema);

export type YardDropGuardState = typeof YardDropGuardStateSchema.Type;

const YardDropGuardDocumentSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  updatedAt: natural,
  yards: YardDropGuardStateSchema,
});

const decodeYardDropGuardDocument = Schema.decodeUnknownOption(YardDropGuardDocumentSchema);
const EMPTY_YARD_DROP_GUARD_STATE: YardDropGuardState = {};

function yardDropGuardKey(source: IngestionSource): string {
  return `yard-drop-guard/v1/${source}.json`;
}

export function readYardDropGuardState(
  bucket: HandoffBucket,
  source: IngestionSource,
): Effect.Effect<YardDropGuardState> {
  const key = yardDropGuardKey(source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return EMPTY_YARD_DROP_GUARD_STATE;

    const text = yield* object.text();

    if (!text) return EMPTY_YARD_DROP_GUARD_STATE;

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      yield* Effect.logWarning("Ignoring unreadable yard drop guard state in R2", {
        source,
        key,
      });

      return EMPTY_YARD_DROP_GUARD_STATE;
    }

    const decoded = decodeYardDropGuardDocument(parsed);

    if (Option.isNone(decoded) || decoded.value.source !== source) {
      yield* Effect.logWarning("Ignoring invalid yard drop guard document in R2", {
        source,
        key,
      });

      return EMPTY_YARD_DROP_GUARD_STATE;
    }

    return decoded.value.yards;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Failed to read yard drop guard state from R2; failing closed", {
            source,
            key,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(EMPTY_YARD_DROP_GUARD_STATE)),
    ),
  );
}

export function storeYardDropGuardState(
  bucket: HandoffBucket,
  source: IngestionSource,
  yards: YardDropGuardState,
  nowMs = Date.now(),
): Effect.Effect<void, unknown> {
  const key = yardDropGuardKey(source);

  return Effect.gen(function* () {
    const entries = Object.entries(yards);

    if (entries.length === 0 && bucket.delete) {
      yield* bucket.delete(key);

      return;
    }

    yield* bucket.put(
      key,
      JSON.stringify({
        version: 1,
        source,
        updatedAt: nowMs,
        yards: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))),
      }),
      {
        httpMetadata: { contentType: "application/json" },
      },
    );
  }).pipe(Effect.provide(RuntimeContext.phantom));
}
