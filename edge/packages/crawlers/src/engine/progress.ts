import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  CensusVehicle,
  IngestionSource,
  type IngestionDay,
  type JsonValue,
  type PageRequest,
  type UnreadableSlice,
} from "./public.ts";

/**
 * Ephemeral R2 prefix for unified crawler engine parts and spilled cursors.
 *
 * R2 lifecycle cleanup note: when wiring live sources to the cloud driver, add a
 * 7-day Age expiration rule for `engine-progress/v1/` alongside
 * `HANDOFF_SNAPSHOTS_LIFECYCLE_RULES` in `edge/apps/hosted/cloud/src/ingestion-worker.ts`.
 */
export const ENGINE_PROGRESS_R2_PREFIX = "engine-progress/v1";

export class PartStoreError extends Schema.TaggedError<PartStoreError>()("PartStoreError", {
  key: Schema.String,
  operation: Schema.Literals(["get", "put", "decode", "integrity", "ownership"]),
  message: Schema.String,
}) {}

export interface EnginePartStore {
  readonly putBytes: (key: string, bytes: Uint8Array) => Effect.Effect<void, PartStoreError>;
  readonly getBytes: (key: string) => Effect.Effect<Uint8Array | null, PartStoreError>;
}

export interface InMemoryPartStore extends EnginePartStore {
  readonly keys: () => readonly string[];
  readonly size: () => number;
}

export function createInMemoryPartStore(): InMemoryPartStore {
  const objects = new Map<string, Uint8Array>();

  return {
    putBytes: (key, bytes) =>
      Effect.sync(() => {
        objects.set(key, new Uint8Array(bytes));
      }),
    getBytes: (key) =>
      Effect.sync(() => {
        const found = objects.get(key);

        return found === undefined ? null : new Uint8Array(found);
      }),
    keys: () => [...objects.keys()].sort(),
    size: () => objects.size,
  };
}

const nonEmptyText = Schema.NonEmptyString;
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256Schema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const PageKindSchema = Schema.Literals([
  "owner-guard",
  "config-guard",
  "directory",
  "listing",
  "detail",
  "enrichment",
  "closing-check",
]);

const CompletedPageReceiptSchema = Schema.Struct({
  key: nonEmptyText,
  kind: PageKindSchema,
  yardCode: Schema.NullOr(Schema.String),
  sliceKey: Schema.NullOr(Schema.String),
  requestSha256: sha256Schema,
  bodySha256: sha256Schema,
  bytes: natural,
  rowCount: natural,
  claimedTotal: Schema.NullOr(natural),
  status: Schema.Int,
  cfCacheStatus: Schema.NullOr(Schema.String),
  ageSeconds: Schema.NullOr(natural),
  completedAt: natural,
});

export type CompletedPageReceipt = typeof CompletedPageReceiptSchema.Type;

const ObservedVinEntrySchema = Schema.Struct({
  vin: nonEmptyText,
  yardCode: nonEmptyText,
  identityKey: nonEmptyText,
  accepted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.String),
});

export type ObservedVinEntry = typeof ObservedVinEntrySchema.Type;

const StagedVehicleEntrySchema = Schema.Struct({
  identityKey: nonEmptyText,
  pageKey: nonEmptyText,
  vehicle: CensusVehicle,
});

export type StagedVehicleEntry = typeof StagedVehicleEntrySchema.Type;

const VehiclePartPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  ordinal: natural,
  vehicles: Schema.Array(StagedVehicleEntrySchema),
});

const ObservedVinPartPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  ordinal: natural,
  observations: Schema.Array(ObservedVinEntrySchema),
});

const ReceiptPartPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  ordinal: natural,
  receipts: Schema.Array(CompletedPageReceiptSchema),
});

const VehiclePartRefSchema = Schema.Struct({
  key: nonEmptyText,
  sha256: sha256Schema,
  count: natural,
  yardCodes: Schema.Array(nonEmptyText),
});

export type VehiclePartRef = typeof VehiclePartRefSchema.Type;

const CountedPartRefSchema = Schema.Struct({
  key: nonEmptyText,
  sha256: sha256Schema,
  count: natural,
});

export type ObservedVinPartRef = typeof CountedPartRefSchema.Type;

export type ReceiptPartRef = typeof CountedPartRefSchema.Type;

const EngineCountsSchema = Schema.Struct({
  raw: natural,
  accepted: natural,
  rejected: natural,
  duplicates: natural,
  pagesDone: natural,
  totalBytes: natural,
});

export type EngineCounts = typeof EngineCountsSchema.Type;

const YardProgressStatsSchema = Schema.Struct({
  yardCode: nonEmptyText,
  listingPages: natural,
  observedRows: natural,
  claimedTotal: Schema.NullOr(natural),
  truncated: Schema.Boolean,
});

export type YardProgressStats = typeof YardProgressStatsSchema.Type;

const TransportBlockedYardSchema = Schema.Struct({
  yardCode: nonEmptyText,
  reason: Schema.Literals(["transport-blocked", "unreadable-opening"]),
  detail: Schema.String,
});

export type TransportBlockedYard = typeof TransportBlockedYardSchema.Type;

const PageRequestSchema = Schema.Struct({
  key: nonEmptyText,
  kind: PageKindSchema,
  url: nonEmptyText,
  method: Schema.optionalKey(Schema.Literals(["GET", "POST"])),
  contentType: Schema.optionalKey(
    Schema.Literals(["application/json", "application/x-www-form-urlencoded"]),
  ),
  body: Schema.optionalKey(Schema.String),
  extraHeaders: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  expectedMime: Schema.Literals(["text/html", "application/json", "application/xml"]),
  allowedStatuses: Schema.optionalKey(Schema.Array(Schema.Int)),
  allowCrossHostRedirect: Schema.optionalKey(Schema.Boolean),
  allowedContentTypes: Schema.optionalKey(Schema.Array(Schema.String)),
  bodyMode: Schema.optionalKey(Schema.Literals(["text", "stream"])),
  yardCode: Schema.optionalKey(Schema.String),
  slice: Schema.optionalKey(
    Schema.Struct({
      key: nonEmptyText,
      make: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      advertisedCount: Schema.optionalKey(natural),
    }),
  ),
  secondRead: Schema.optionalKey(Schema.Literals(["required", "bookend", "skip"])),
});

const YardDefinitionSchema = Schema.Struct({
  code: nonEmptyText,
  name: nonEmptyText,
  operator: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  stateName: Schema.String,
  postalCode: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Finite),
  lng: Schema.NullOr(Schema.Finite),
  websiteUrl: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  service: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("self_service") }),
    Schema.Struct({ kind: Schema.Literal("full_service") }),
    Schema.Struct({ kind: Schema.Literal("both") }),
    Schema.Struct({ kind: Schema.Literal("unknown"), reason: Schema.String }),
  ]),
  initialMinimumCount: natural,
});

const EngineProgressPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: nonEmptyText,
  startedAt: natural,
  lifetimeExpiresAt: natural,
  restartsThisAttempt: natural,
  phase: Schema.Literals(["opening", "crawling", "closing", "complete"]),
  waiting: Schema.Array(PageRequestSchema),
  doneKeys: Schema.Array(nonEmptyText),
  closingCandidates: Schema.Array(PageRequestSchema),
  counts: EngineCountsSchema,
  yardStats: Schema.Array(YardProgressStatsSchema),
  unreadableSlices: Schema.Array(
    Schema.Struct({
      yardCode: nonEmptyText,
      sliceKey: nonEmptyText,
      make: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      reason: Schema.String,
      advertisedCount: Schema.optionalKey(natural),
    }),
  ),
  enrichmentDiscrepancies: Schema.Array(
    Schema.Struct({
      yardCode: nonEmptyText,
      stockNumber: nonEmptyText,
      vin: Schema.NullOr(Schema.String),
      year: Schema.NullOr(Schema.Int),
      make: Schema.NullOr(Schema.String),
      model: Schema.NullOr(Schema.String),
      kind: Schema.Literals(["roster-only", "enrichment-only", "conflict"]),
      detail: Schema.String,
    }),
  ),
  guardFailures: Schema.Array(
    Schema.Struct({
      yardCode: nonEmptyText,
      reason: Schema.Literals(["owner-or-config-changed", "yard-disabled"]),
      detail: Schema.String,
    }),
  ),
  transportBlockedYards: Schema.Array(TransportBlockedYardSchema),
  discoveredYards: Schema.Array(YardDefinitionSchema),
  vehicleParts: Schema.Array(VehiclePartRefSchema),
  closingVehicleParts: Schema.Array(VehiclePartRefSchema),
  observedVinParts: Schema.Array(CountedPartRefSchema),
  receiptParts: Schema.Array(CountedPartRefSchema),
  sourceState: Schema.optionalKey(Schema.Json),
});

export type EngineProgressV1<TState extends JsonValue | undefined = JsonValue | undefined> = Omit<
  typeof EngineProgressPayloadSchema.Type,
  "day" | "waiting" | "closingCandidates" | "unreadableSlices" | "sourceState"
> & {
  readonly day: IngestionDay;
  readonly waiting: readonly PageRequest[];
  readonly closingCandidates: readonly PageRequest[];
  readonly unreadableSlices: readonly UnreadableSlice[];
  readonly sourceState?: TState | undefined;
};

export interface CursorLifetimeMetadata {
  readonly startedAt: number;
  readonly lifetimeExpiresAt: number;
  readonly restartsThisAttempt: number;
}

export type EngineCursorEnvelope =
  | {
      readonly encoding: "json-v1";
      readonly rawBytes: number;
      readonly lifetime: CursorLifetimeMetadata;
      readonly payload: EngineProgressV1;
    }
  | {
      readonly encoding: "gzip-base64-v1";
      readonly rawBytes: number;
      readonly compressedBytes: number;
      readonly wireBytes: number;
      readonly sha256: string;
      readonly lifetime: CursorLifetimeMetadata;
      readonly data: string;
    }
  | {
      readonly encoding: "r2-spill-v1";
      readonly rawBytes: number;
      readonly compressedBytes: number;
      readonly cursorSpillKey: string;
      readonly sha256: string;
      readonly source: IngestionSource;
      readonly day: IngestionDay;
      readonly runId: string;
      readonly phase: EngineProgressV1["phase"];
      readonly lifetime: CursorLifetimeMetadata;
      readonly counts: EngineCounts;
    };

export interface PackCursorResult {
  readonly envelope: EngineCursorEnvelope;
  readonly warnings: readonly string[];
  readonly spilledToR2: boolean;
}

export interface PackCursorOptions {
  readonly gzipThresholdBytes?: number | undefined;
  readonly warnBytes?: number | undefined;
  readonly softLimitBytes?: number | undefined;
  readonly onWarning?: ((warning: string) => void) | undefined;
}

export interface RunKeyScope {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writePart(
  store: EnginePartStore,
  scope: RunKeyScope,
  prefix: string,
  ordinal: number,
  jsonText: string,
): Effect.Effect<{ readonly key: string; readonly sha256: string }, PartStoreError> {
  return Effect.gen(function* () {
    const compressed = new Uint8Array(gzipSync(new TextEncoder().encode(jsonText)));
    const digest = sha256Hex(compressed);
    const key = `${ENGINE_PROGRESS_R2_PREFIX}/${scope.day}/${scope.source}/${scope.runId}/${prefix}-${String(ordinal).padStart(5, "0")}-${digest.slice(0, 12)}.json.gz`;
    yield* store.putBytes(key, compressed);

    return { key, sha256: digest };
  });
}

function decodeGzipBytes<S extends Schema.Top & { readonly DecodingServices: never }>(
  key: string,
  compressed: Uint8Array,
  expectedSha256: string | null,
  schema: S,
): Effect.Effect<S["Type"], PartStoreError> {
  return Effect.gen(function* () {
    if (expectedSha256 !== null) {
      const actualSha256 = sha256Hex(compressed);

      if (actualSha256 !== expectedSha256) {
        return yield* new PartStoreError({
          key,
          operation: "integrity",
          message: `SHA-256 mismatch for ${key}: expected ${expectedSha256}, got ${actualSha256}.`,
        });
      }
    }

    const decodedText = yield* Effect.try({
      try: () => new TextDecoder().decode(gunzipSync(compressed)),
      catch: (cause) =>
        new PartStoreError({
          key,
          operation: "decode",
          message: `Failed to gunzip ${key}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(decodedText).pipe(
      Effect.mapError(
        (cause) =>
          new PartStoreError({
            key,
            operation: "decode",
            message: `Failed to decode ${key}: ${String(cause)}`,
          }),
      ),
    );
  });
}

function readGzippedJson<S extends Schema.Top & { readonly DecodingServices: never }>(
  store: EnginePartStore,
  key: string,
  expectedSha256: string | null,
  schema: S,
): Effect.Effect<S["Type"], PartStoreError> {
  return Effect.gen(function* () {
    const compressed = yield* store.getBytes(key);

    if (compressed === null) {
      return yield* new PartStoreError({
        key,
        operation: "get",
        message: `Missing R2 object at ${key}.`,
      });
    }

    return yield* decodeGzipBytes(key, compressed, expectedSha256, schema);
  });
}

function verifyOwnership(
  progress: EngineProgressV1,
  expected?: { readonly source: IngestionSource; readonly runId: string },
): Effect.Effect<EngineProgressV1, PartStoreError> {
  if (
    expected !== undefined &&
    (progress.source !== expected.source || progress.runId !== expected.runId)
  ) {
    return Effect.fail(
      new PartStoreError({
        key: `cursor:${progress.source}:${progress.runId}`,
        operation: "ownership",
        message: `Cursor belongs to ${progress.source}/${progress.runId}, not active run ${expected.source}/${expected.runId}.`,
      }),
    );
  }

  return Effect.succeed(progress);
}

function fromDecodedProgress(decoded: typeof EngineProgressPayloadSchema.Type): EngineProgressV1 {
  // SAFETY: EngineProgressPayloadSchema validated exact YYYY-MM-DD day format without mangling zeros.
  return { ...decoded, day: decoded.day as IngestionDay };
}

export const EngineProgress = {
  emptyCounts(): EngineCounts {
    return { raw: 0, accepted: 0, rejected: 0, duplicates: 0, pagesDone: 0, totalBytes: 0 };
  },

  writeVehiclePart(
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    entries: readonly StagedVehicleEntry[],
    phaseTag: "opening" | "closing" = "opening",
  ): Effect.Effect<VehiclePartRef, PartStoreError> {
    return writePart(
      store,
      scope,
      `vehicles-${phaseTag}`,
      ordinal,
      JSON.stringify({ version: 1, ordinal, vehicles: entries }),
    ).pipe(
      Effect.map((written) => ({
        key: written.key,
        sha256: written.sha256,
        count: entries.length,
        yardCodes: [...new Set(entries.map((entry) => entry.vehicle.locationCode))].sort(),
      })),
    );
  },

  readVehiclePart(
    store: EnginePartStore,
    ref: VehiclePartRef,
  ): Effect.Effect<readonly StagedVehicleEntry[], PartStoreError> {
    return readGzippedJson(store, ref.key, ref.sha256, VehiclePartPayloadSchema).pipe(
      Effect.map((decoded) => decoded.vehicles),
    );
  },

  writeObservedVinPart(
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    observations: readonly ObservedVinEntry[],
  ): Effect.Effect<ObservedVinPartRef, PartStoreError> {
    return writePart(
      store,
      scope,
      "observed-vins",
      ordinal,
      JSON.stringify({ version: 1, ordinal, observations }),
    ).pipe(Effect.map((w) => ({ key: w.key, sha256: w.sha256, count: observations.length })));
  },

  readObservedVinPart(
    store: EnginePartStore,
    ref: ObservedVinPartRef,
  ): Effect.Effect<readonly ObservedVinEntry[], PartStoreError> {
    return readGzippedJson(store, ref.key, ref.sha256, ObservedVinPartPayloadSchema).pipe(
      Effect.map((decoded) => decoded.observations),
    );
  },

  writeReceiptPart(
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    receipts: readonly CompletedPageReceipt[],
  ): Effect.Effect<ReceiptPartRef, PartStoreError> {
    return writePart(
      store,
      scope,
      "receipts",
      ordinal,
      JSON.stringify({ version: 1, ordinal, receipts }),
    ).pipe(Effect.map((w) => ({ key: w.key, sha256: w.sha256, count: receipts.length })));
  },

  readReceiptPart(
    store: EnginePartStore,
    ref: ReceiptPartRef,
  ): Effect.Effect<readonly CompletedPageReceipt[], PartStoreError> {
    return readGzippedJson(store, ref.key, ref.sha256, ReceiptPartPayloadSchema).pipe(
      Effect.map((decoded) => decoded.receipts),
    );
  },

  packCursor<TState extends JsonValue | undefined>(
    progress: EngineProgressV1<TState>,
    store: EnginePartStore,
    options?: PackCursorOptions,
  ): Effect.Effect<PackCursorResult, PartStoreError> {
    return Effect.gen(function* () {
      const gzipThresholdBytes =
        options?.gzipThresholdBytes ?? ENGINE_LIMITS.cursorGzipThresholdBytes;

      const warnBytes = options?.warnBytes ?? ENGINE_LIMITS.cursorWarnBytes;
      const softLimitBytes = options?.softLimitBytes ?? ENGINE_LIMITS.cursorSoftLimitBytes;
      const warnings: string[] = [];

      const warn = (msg: string) => {
        warnings.push(msg);
        options?.onWarning?.(msg);
      };

      const lifetime: CursorLifetimeMetadata = {
        startedAt: progress.startedAt,
        lifetimeExpiresAt: progress.lifetimeExpiresAt,
        restartsThisAttempt: progress.restartsThisAttempt,
      };

      const rawBuffer = new TextEncoder().encode(JSON.stringify(progress));
      const rawBytes = rawBuffer.byteLength;

      if (rawBytes <= gzipThresholdBytes) {
        if (rawBytes >= warnBytes) {
          warn(`Cursor for ${progress.source} (${progress.runId}) reached ${rawBytes} bytes.`);
        }

        return {
          envelope: { encoding: "json-v1", rawBytes, lifetime, payload: progress },
          warnings,
          spilledToR2: false,
        };
      }

      const compressed = new Uint8Array(gzipSync(rawBuffer));
      const digest = sha256Hex(compressed);
      const data = Buffer.from(compressed).toString("base64");
      const wireBytes = Buffer.byteLength(data, "utf8");

      if (wireBytes >= warnBytes) {
        warn(
          `Cursor for ${progress.source} (${progress.runId}) reached ${wireBytes} wire bytes, exceeding 50% warning threshold (${warnBytes} bytes).`,
        );
      }

      if (wireBytes > softLimitBytes) {
        const cursorSpillKey = `${ENGINE_PROGRESS_R2_PREFIX}/${progress.day}/${progress.source}/${progress.runId}/cursor-spill-${digest.slice(0, 12)}.json.gz`;
        yield* store.putBytes(cursorSpillKey, compressed);
        warn(
          `Cursor for ${progress.source} (${progress.runId}) exceeded ${softLimitBytes}-byte soft limit; spilled cursor state cleanly to R2 at ${cursorSpillKey}.`,
        );

        return {
          envelope: {
            encoding: "r2-spill-v1",
            rawBytes,
            compressedBytes: compressed.byteLength,
            cursorSpillKey,
            sha256: digest,
            source: progress.source,
            day: progress.day,
            runId: progress.runId,
            phase: progress.phase,
            lifetime,
            counts: progress.counts,
          },
          warnings,
          spilledToR2: true,
        };
      }

      return {
        envelope: {
          encoding: "gzip-base64-v1",
          rawBytes,
          compressedBytes: compressed.byteLength,
          wireBytes,
          sha256: digest,
          lifetime,
          data,
        },
        warnings,
        spilledToR2: false,
      };
    });
  },

  unpackCursor(
    envelope: EngineCursorEnvelope,
    store: EnginePartStore,
    expected?: { readonly source: IngestionSource; readonly runId: string },
  ): Effect.Effect<EngineProgressV1, PartStoreError> {
    if (envelope.encoding === "json-v1") {
      return verifyOwnership(envelope.payload, expected);
    }

    if (envelope.encoding === "r2-spill-v1") {
      return readGzippedJson(
        store,
        envelope.cursorSpillKey,
        envelope.sha256,
        EngineProgressPayloadSchema,
      ).pipe(Effect.flatMap((decoded) => verifyOwnership(fromDecodedProgress(decoded), expected)));
    }

    const compressed = new Uint8Array(Buffer.from(envelope.data, "base64"));

    return decodeGzipBytes(
      "cursor:gzip-base64-v1",
      compressed,
      envelope.sha256,
      EngineProgressPayloadSchema,
    ).pipe(Effect.flatMap((decoded) => verifyOwnership(fromDecodedProgress(decoded), expected)));
  },
} as const;
