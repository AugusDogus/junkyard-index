import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { CensusIdentity, CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { IngestionDay } from "./contracts.ts";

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

export const ProgressCheckpoint = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDay,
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
});

export type ProgressCheckpoint = typeof ProgressCheckpoint.Type;

function progressCheckpointKey(day: typeof IngestionDay.Type, source: IngestionSource): string {
  return `progress/v1/${day}/${source}.json`;
}

export function storeProgressCheckpoint(bucket: HandoffBucket, checkpoint: ProgressCheckpoint) {
  const key = progressCheckpointKey(checkpoint.day, checkpoint.source);

  return bucket
    .put(key, JSON.stringify(checkpoint), {
      httpMetadata: { contentType: "application/json" },
    })
    .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom));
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

function parseProgressCheckpoint(text: string): ProgressCheckpoint | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  // Validate in place without deep-cloning 60k+ vehicle objects on Worker resume.
  return isProgressCheckpoint(parsed) ? parsed : null;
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

    return parseProgressCheckpoint(text);
  }).pipe(Effect.provide(RuntimeContext.phantom));
}
