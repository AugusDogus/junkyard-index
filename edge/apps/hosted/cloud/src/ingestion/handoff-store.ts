import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Option, Schema } from "effect";
import { CensusIdentity, CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { IngestionDay } from "./contracts.ts";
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

export interface HandoffBucket {
  readonly put: (
    key: string,
    value: string,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string };
      readonly customMetadata?: Record<string, string>;
    },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
  readonly get: (
    key: string,
  ) => Effect.Effect<
    { readonly text: () => Effect.Effect<string, unknown, RuntimeContext> } | null,
    unknown,
    RuntimeContext
  >;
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

export function readTerminalCursor(bucket: HandoffBucket, source: IngestionSource) {
  return Effect.gen(function* () {
    const object = yield* bucket.get(terminalCursorKey(source));

    if (!object) return null;

    const text = yield* object.text();

    if (!text) return null;

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }

    const decoded = decodeTerminalCursorRecord(parsed);

    if (Option.isNone(decoded) || decoded.value.source !== source) return null;

    return decoded.value;
  }).pipe(Effect.provide(RuntimeContext.phantom));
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
  pendingPublish: Schema.optionalKey(CensusIdentity),
  pagesProcessed: natural,
  raw: natural,
  processed: natural,
  rejected: natural,
  reportedDuplicates: natural,
  yards: Schema.Array(CensusYard),
  vehicles: Schema.Array(CensusVehicle),
  observed: Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      locationCode: Schema.NonEmptyString,
    }),
  ),
  vehicleParts: Schema.optionalKey(natural),
  consecutiveCooldowns: Schema.optionalKey(natural),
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
  pendingPublish: Schema.optionalKey(CensusIdentity),
  staged: Schema.optionalKey(Schema.Boolean),
  pagesProcessed: natural,
  raw: natural,
  processed: natural,
  rejected: natural,
  reportedDuplicates: natural,
  yards: Schema.Array(CensusYard),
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
) {
  const key = progressCheckpointKey(checkpoint.day, checkpoint.source);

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
}

export function clearProgressCheckpoint(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  options?: ClearProgressCheckpointOptions,
) {
  const key = progressCheckpointKey(day, source);

  return Effect.gen(function* () {
    const keysToDelete: string[] = [];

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
        }
      }

      if (options?.extraPartKeys) {
        for (const extraKey of options.extraPartKeys) keysToDelete.push(extraKey);
      }

      if (bucket.list) {
        const prefix = progressCheckpointPartsPrefix(day, source);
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
) {
  const key = progressCheckpointKey(day, source);

  return Effect.gen(function* () {
    const object = yield* bucket.get(key);

    if (!object) return null;

    const text = yield* object.text();

    if (!text) return null;

    const manifest = parseProgressCheckpoint(text);

    if (!manifest) return null;

    // Version 2 manifests reference immutable R2 vehicle parts loaded lazily at staging.
    if (manifest.version === 2) return manifest;

    const partCount = manifest.vehicleParts ?? 0;

    if (partCount === 0) return manifest;

    const vehicles: CensusVehicle[] = [...manifest.vehicles];

    for (let index = 0; index < partCount; index += 1) {
      const partObj = yield* bucket.get(progressCheckpointPartKey(day, source, index));

      if (!partObj) return null;

      const partText = yield* partObj.text();

      if (!partText) return null;

      const partVehicles = parseProgressCheckpointPart(partText);

      if (!partVehicles) return null;

      for (const vehicle of partVehicles) vehicles.push(vehicle);
    }

    return {
      ...manifest,
      vehicles,
    } satisfies ProgressCheckpointV1;
  }).pipe(Effect.provide(RuntimeContext.phantom));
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

export function storeRunDiagnostics(bucket: HandoffBucket, record: RunDiagnostics) {
  const body = serializeRunDiagnostics(record);
  const runKey = diagnosticsRunKey(record.day, record.source, record.runId);
  const latestKey = diagnosticsLatestKey(record.day, record.source);

  const options = {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { runId: record.runId, outcome: record.outcome },
  };

  return Effect.gen(function* () {
    yield* bucket.put(runKey, body, options);
    yield* bucket.put(latestKey, body, options);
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
