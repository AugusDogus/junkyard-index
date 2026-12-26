import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { CensusIdentity, CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { IngestionDay, KernelUsageEvent } from "./contracts.ts";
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

export const ProgressCheckpoint = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
  crawlStartedAt: Schema.optionalKey(natural),
  cursor: Schema.Unknown,
  checkpointState: Schema.optionalKey(Schema.Unknown),
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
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

export type ProgressCheckpoint = typeof ProgressCheckpoint.Type;

const CHECKPOINT_VEHICLE_PART_SIZE = 10_000;
const ProgressCheckpointVehiclePart = Schema.Array(CensusVehicle);
const isProgressCheckpointVehiclePart = Schema.is(ProgressCheckpointVehiclePart);

const decodeProgressCheckpointVehiclePart = Schema.decodeUnknownOption(
  ProgressCheckpointVehiclePart,
);

const PROGRESS_CHECKPOINT_KEYS = new Set(Object.keys(ProgressCheckpoint.fields));
const CENSUS_YARD_KEYS = new Set(Object.keys(CensusYard.fields));
const CENSUS_VEHICLE_KEYS = new Set(Object.keys(CensusVehicle.fields));
const OBSERVED_KEYS = new Set(["vin", "locationCode"]);
const CHECKPOINT_DIAGNOSTICS_KEYS = new Set(Object.keys(CheckpointDiagnostics.fields));
const YARD_ISSUE_KEYS = new Set(["code", "disposition", "reason"]);
const DEFERRAL_DIAGNOSTIC_KEYS = new Set(["status", "retryAfter", "elapsedMs", "kind", "message"]);

type StrictCheckpointRecord =
  | ProgressCheckpoint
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

function isStrictProgressCheckpoint(value: unknown): value is ProgressCheckpoint {
  if (!isProgressCheckpoint(value) || hasExcessKeys(value, PROGRESS_CHECKPOINT_KEYS)) return false;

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

function isStrictVehiclePart(value: unknown): value is readonly CensusVehicle[] {
  if (!isProgressCheckpointVehiclePart(value)) return false;

  for (const vehicle of value) {
    if (hasExcessKeys(vehicle, CENSUS_VEHICLE_KEYS)) return false;
  }

  return true;
}

function progressCheckpointKey(day: typeof IngestionDay.Type, source: IngestionSource): string {
  return `progress/v2/${day}/${source}.json`;
}

function progressCheckpointPartKey(
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  partIndex: number,
): string {
  return `progress/v2/${day}/${source}.part-${partIndex}.json`;
}

export function storeProgressCheckpoint(
  bucket: HandoffBucket,
  checkpoint: ProgressCheckpoint,
  partSize = CHECKPOINT_VEHICLE_PART_SIZE,
) {
  const key = progressCheckpointKey(checkpoint.day, checkpoint.source);

  return Effect.gen(function* () {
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

    const manifest: ProgressCheckpoint = {
      ...checkpoint,
      vehicles: [],
      vehicleParts: partCount,
    };

    yield* bucket.put(key, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
    });
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export function clearProgressCheckpoint(
  bucket: HandoffBucket,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
) {
  const key = progressCheckpointKey(day, source);

  return bucket
    .put(key, "", { httpMetadata: { contentType: "application/json" } })
    .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

const isProgressCheckpoint = Schema.is(ProgressCheckpoint);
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
  if (isStrictProgressCheckpoint(parsed)) return parsed;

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
    } satisfies ProgressCheckpoint;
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

const R2_CHECKPOINT_STATE_RE =
  /^checkpoint-state\/v1\/[a-z0-9-]+\/[A-Za-z0-9._-]+\/[a-f0-9-]+\.json\.gz$/u;

export function isR2CheckpointStatePath(path: string): boolean {
  return R2_CHECKPOINT_STATE_RE.test(path);
}

export function storeCheckpointState(bucket: HandoffBucket, path: string, packed: string) {
  return bucket
    .put(path, packed, {
      httpMetadata: { contentType: "text/plain" },
    })
    .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
}

export function readCheckpointState(bucket: HandoffBucket, path: string) {
  return Effect.gen(function* () {
    const object = yield* bucket.get(path);

    if (!object) return null;

    const text = yield* object.text();

    return text.length > 0 ? text : null;
  }).pipe(Effect.provide(RuntimeContext.phantom));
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

function kernelUsageKey(source: IngestionSource, month: string): string {
  return `kernel-usage/v1/${source}/${month}.json`;
}

export function readKernelUsageEntries(
  bucket: HandoffBucket,
  source: IngestionSource,
  month: string,
) {
  return Effect.gen(function* () {
    const object = yield* bucket.get(kernelUsageKey(source, month));

    if (!object) return EMPTY_KERNEL_USAGE;

    const text = yield* object.text();

    if (!text) return EMPTY_KERNEL_USAGE;

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      return EMPTY_KERNEL_USAGE;
    }

    const decoded = decodeKernelUsageLedger(parsed);

    if (Option.isNone(decoded) || decoded.value.source !== source || decoded.value.month !== month)
      return EMPTY_KERNEL_USAGE;

    return decoded.value.entries;
  }).pipe(Effect.provide(RuntimeContext.phantom));
}

export function mergeKernelUsageEntries(
  bucket: HandoffBucket,
  source: IngestionSource,
  month: string,
  events: readonly KernelUsageEvent[],
) {
  if (events.length === 0) return Effect.void;

  return Effect.gen(function* () {
    const existing = yield* readKernelUsageEntries(bucket, source, month);
    const byId = new Map<string, KernelUsageEvent>(existing.map((entry) => [entry.id, entry]));

    for (const event of events) {
      byId.set(event.id, event);
    }

    const body = JSON.stringify({
      version: 1,
      source,
      month,
      entries: [...byId.values()],
    });

    yield* bucket.put(kernelUsageKey(source, month), body, {
      httpMetadata: { contentType: "application/json" },
    });
  }).pipe(Effect.provide(RuntimeContext.phantom));
}
