import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  CensusVehicle,
  IngestionSource,
  type CarryFingerprint,
  type IngestionDay,
  type JsonRecord,
  type JsonValue,
  type PageRequest,
  type RosterEnrichmentDiscrepancy,
  type UnreadableSlice,
  type YardDefinition,
  type YardGuardFailure,
} from "./public.ts";

// ============================================================================
// 1. R2 Part Store Abstraction & Errors
// ============================================================================

export class PartStoreError extends Schema.TaggedError<PartStoreError>()("PartStoreError", {
  key: Schema.String,
  operation: Schema.Literals(["get", "put", "decode", "integrity"]),
  message: Schema.String,
}) {}

export interface EnginePartStore {
  readonly putBytes: (key: string, bytes: Uint8Array) => Effect.Effect<void, PartStoreError>;
  readonly getBytes: (key: string) => Effect.Effect<Uint8Array | null, PartStoreError>;
}

export interface InMemoryPartStore extends EnginePartStore {
  readonly keys: () => readonly string[];
  readonly size: () => number;
  readonly snapshot: () => ReadonlyMap<string, Uint8Array>;
}

export function createInMemoryPartStore(): InMemoryPartStore {
  const objects = new Map<string, Uint8Array>();

  return {
    putBytes(key, bytes) {
      return Effect.sync(() => {
        objects.set(key, new Uint8Array(bytes));
      });
    },

    getBytes(key) {
      return Effect.sync(() => {
        const found = objects.get(key);

        return found === undefined ? null : new Uint8Array(found);
      });
    },

    keys() {
      return [...objects.keys()].sort();
    },

    size() {
      return objects.size;
    },

    snapshot() {
      return new Map(objects);
    },
  };
}

// ============================================================================
// 2. R2 Part Payloads (Cars, Observed VINs, Page Receipts — NEVER Inline)
// ============================================================================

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

export const CompletedPageReceiptSchema = Schema.Struct({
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

export const ObservedVinEntrySchema = Schema.Struct({
  vin: nonEmptyText,
  yardCode: nonEmptyText,
  identityKey: nonEmptyText,
  accepted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.String),
});

export type ObservedVinEntry = typeof ObservedVinEntrySchema.Type;

export const VehiclePartPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  ordinal: natural,
  vehicles: Schema.Array(
    Schema.Struct({
      identityKey: nonEmptyText,
      vehicle: CensusVehicle,
      /** Present only on prior vehicles kept verbatim (unreadable slice or two-list disagreement). */
      preservedLastSeenAt: Schema.optionalKey(natural),
    }),
  ),
});

export interface StagedVehicleEntry {
  readonly identityKey: string;
  readonly vehicle: CensusVehicle;
  readonly preservedLastSeenAt?: number | undefined;
}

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

export const VehiclePartRefSchema = Schema.Struct({
  key: nonEmptyText,
  sha256: sha256Schema,
  count: natural,
  yardCodes: Schema.Array(nonEmptyText),
});

export type VehiclePartRef = typeof VehiclePartRefSchema.Type;

export const ObservedVinPartRefSchema = Schema.Struct({
  key: nonEmptyText,
  sha256: sha256Schema,
  count: natural,
});

export type ObservedVinPartRef = typeof ObservedVinPartRefSchema.Type;

export const ReceiptPartRefSchema = Schema.Struct({
  key: nonEmptyText,
  sha256: sha256Schema,
  count: natural,
});

export type ReceiptPartRef = typeof ReceiptPartRefSchema.Type;

// ============================================================================
// 3. Engine Progress Schema (Compact Cursor — NO Inline Cars or Receipts)
// ============================================================================

export const EngineCountsSchema = Schema.Struct({
  raw: natural,
  accepted: natural,
  rejected: natural,
  duplicates: natural,
  pagesDone: natural,
  totalBytes: natural,
});

export type EngineCounts = typeof EngineCountsSchema.Type;

export const YardProgressStatsSchema = Schema.Struct({
  yardCode: nonEmptyText,
  listingPages: natural,
  observedRows: natural,
  claimedTotal: Schema.NullOr(natural),
  truncated: Schema.Boolean,
});

export type YardProgressStats = typeof YardProgressStatsSchema.Type;

export const TransportBlockedYardSchema = Schema.Struct({
  yardCode: nonEmptyText,
  reason: Schema.Literals(["transport-blocked", "unreadable-opening"]),
  detail: Schema.String,
});

export type TransportBlockedYard = typeof TransportBlockedYardSchema.Type;

const PageSliceSchema = Schema.Struct({
  key: nonEmptyText,
  make: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  advertisedCount: Schema.optionalKey(natural),
});

const BodyModeSchema = Schema.Literals(["text", "stream"]);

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
  bodyMode: Schema.optionalKey(BodyModeSchema),
  yardCode: Schema.optionalKey(Schema.String),
  slice: Schema.optionalKey(PageSliceSchema),
  kvCacheKey: Schema.optionalKey(Schema.String),
  carryKey: Schema.optionalKey(Schema.String),
  secondRead: Schema.optionalKey(Schema.Literals(["required", "bookend", "skip"])),
});

const YardServiceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("self_service") }),
  Schema.Struct({ kind: Schema.Literal("full_service") }),
  Schema.Struct({ kind: Schema.Literal("both") }),
  Schema.Struct({ kind: Schema.Literal("unknown"), reason: Schema.String }),
]);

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
  service: YardServiceSchema,
  initialMinimumCount: natural,
});

const UnreadableSliceSchema = Schema.Struct({
  yardCode: nonEmptyText,
  sliceKey: nonEmptyText,
  make: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  reason: Schema.String,
  advertisedCount: Schema.optionalKey(natural),
});

const RosterEnrichmentDiscrepancySchema = Schema.Struct({
  yardCode: nonEmptyText,
  stockNumber: nonEmptyText,
  vin: Schema.NullOr(Schema.String),
  year: Schema.NullOr(Schema.Int),
  make: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["roster-only", "enrichment-only", "conflict"]),
  detail: Schema.String,
});

const YardGuardFailureSchema = Schema.Struct({
  yardCode: nonEmptyText,
  reason: Schema.Literals(["owner-or-config-changed", "yard-disabled"]),
  detail: Schema.String,
});

const CarryFingerprintSchema = Schema.Struct({
  key: nonEmptyText,
  hash: nonEmptyText,
  count: natural,
});

const IngestionDaySchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

const EngineProgressPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: IngestionDaySchema,
  runId: nonEmptyText,
  startedAt: natural,
  lifetimeExpiresAt: natural,
  restartsThisAttempt: natural,
  phase: Schema.Literals(["opening", "crawling", "closing", "complete"]),
  waiting: Schema.Array(PageRequestSchema),
  /** Compact set of completed page keys; full receipts live in R2 `receiptParts`. */
  doneKeys: Schema.Array(nonEmptyText),
  closingCandidates: Schema.Array(PageRequestSchema),
  counts: EngineCountsSchema,
  yardStats: Schema.Array(YardProgressStatsSchema),
  unreadableSlices: Schema.Array(UnreadableSliceSchema),
  enrichmentDiscrepancies: Schema.Array(RosterEnrichmentDiscrepancySchema),
  guardFailures: Schema.Array(YardGuardFailureSchema),
  transportBlockedYards: Schema.Array(TransportBlockedYardSchema),
  discoveredYards: Schema.Array(YardDefinitionSchema),
  vehicleParts: Schema.Array(VehiclePartRefSchema),
  closingVehicleParts: Schema.Array(VehiclePartRefSchema),
  observedVinParts: Schema.Array(ObservedVinPartRefSchema),
  receiptParts: Schema.Array(ReceiptPartRefSchema),
  carryFingerprints: Schema.Array(CarryFingerprintSchema),
  previousBaselineKey: Schema.optionalKey(Schema.String),
  sourceState: Schema.optionalKey(Schema.Json),
});

export interface EngineProgressV1<TState extends JsonValue | undefined = JsonValue | undefined> {
  readonly version: 1;
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly startedAt: number;
  readonly lifetimeExpiresAt: number;
  readonly restartsThisAttempt: number;
  readonly phase: "opening" | "crawling" | "closing" | "complete";
  readonly waiting: readonly PageRequest[];
  /** Compact list of done page keys; full receipts live in R2 `receiptParts`. */
  readonly doneKeys: readonly string[];
  readonly closingCandidates: readonly PageRequest[];
  readonly counts: EngineCounts;
  readonly yardStats: readonly YardProgressStats[];
  readonly unreadableSlices: readonly UnreadableSlice[];
  readonly enrichmentDiscrepancies: readonly RosterEnrichmentDiscrepancy[];
  readonly guardFailures: readonly YardGuardFailure[];
  readonly transportBlockedYards: readonly TransportBlockedYard[];
  readonly discoveredYards: readonly YardDefinition[];
  readonly vehicleParts: readonly VehiclePartRef[];
  readonly closingVehicleParts: readonly VehiclePartRef[];
  readonly observedVinParts: readonly ObservedVinPartRef[];
  readonly receiptParts: readonly ReceiptPartRef[];
  readonly carryFingerprints: readonly CarryFingerprint[];
  readonly previousBaselineKey?: string | undefined;
  readonly sourceState?: TState | undefined;
}

/**
 * Single cursor envelope for all sources:
 * - `json-v1`: inline JSON when <= 64 KiB
 * - `gzip-base64-v1`: inline gzip when > 64 KiB and <= 1 MiB
 * - `r2-spill-v1`: automatically spilled to R2 when > 1 MiB (size NEVER fails a crawl)
 */
export type EngineCursorEnvelope =
  | {
      readonly encoding: "json-v1";
      readonly rawBytes: number;
      readonly payload: EngineProgressV1;
    }
  | {
      readonly encoding: "gzip-base64-v1";
      readonly rawBytes: number;
      readonly compressedBytes: number;
      readonly wireBytes: number;
      readonly sha256: string;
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

// ============================================================================
// 4. Carry Baseline & Persistent KV Cache Helpers (R2 Sidecar Objects)
// ============================================================================

const CarryBaselinePayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(CarryFingerprintSchema),
});

const KvPrimitiveSchema = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);

const KvRecordSchema = Schema.Record(Schema.String, KvPrimitiveSchema);

const KvEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  expiresAt: natural,
  value: KvRecordSchema,
});

// ============================================================================
// 5. Internal Hashing, Compression, and Schema Decode Helpers
// ============================================================================

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface EncodedGzipJson {
  readonly rawBytes: number;
  readonly compressed: Uint8Array;
  readonly sha256: string;
}

function encodeGzipJson(value: JsonValue): EncodedGzipJson {
  const jsonText = JSON.stringify(value);
  const raw = new TextEncoder().encode(jsonText);
  const compressed = new Uint8Array(gzipSync(raw));

  return {
    rawBytes: raw.byteLength,
    compressed,
    sha256: sha256Hex(compressed),
  };
}

function writeGzippedObject(
  store: EnginePartStore,
  key: string,
  jsonText: string,
): Effect.Effect<
  { readonly rawBytes: number; readonly compressedBytes: number; readonly sha256: string },
  PartStoreError
> {
  return Effect.gen(function* () {
    const raw = new TextEncoder().encode(jsonText);
    const compressed = new Uint8Array(gzipSync(raw));
    const sha256 = sha256Hex(compressed);
    yield* store.putBytes(key, compressed);

    return {
      rawBytes: raw.byteLength,
      compressedBytes: compressed.byteLength,
      sha256,
    };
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
        message: `Missing R2 object at ${key}. Check retention and part write completion before retrying.`,
      });
    }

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
          message: `Failed to gunzip R2 object at ${key}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(decodedText).pipe(
      Effect.mapError(
        (cause) =>
          new PartStoreError({
            key,
            operation: "decode",
            message: `Failed to decode R2 payload at ${key}: ${String(cause)}`,
          }),
      ),
    );
  });
}

function parseIngestionDay(day: string): IngestionDay {
  const parts = day.split("-");
  const year = Number(parts[0] ?? "1970");
  const month = Number(parts[1] ?? "01");
  const date = Number(parts[2] ?? "01");

  return `${year}-${month}-${date}`;
}

function normalizeProgress(decoded: typeof EngineProgressPayloadSchema.Type): EngineProgressV1 {
  const day = parseIngestionDay(decoded.day);

  return {
    version: decoded.version,
    source: decoded.source,
    day,
    runId: decoded.runId,
    startedAt: decoded.startedAt,
    lifetimeExpiresAt: decoded.lifetimeExpiresAt,
    restartsThisAttempt: decoded.restartsThisAttempt,
    phase: decoded.phase,
    waiting: decoded.waiting.map((page): PageRequest => ({
      key: page.key,
      kind: page.kind,
      url: page.url,
      method: page.method,
      contentType: page.contentType,
      body: page.body,
      extraHeaders: page.extraHeaders,
      expectedMime: page.expectedMime,
      bodyMode: page.bodyMode,
      yardCode: page.yardCode,
      slice: page.slice,
      kvCacheKey: page.kvCacheKey,
      carryKey: page.carryKey,
      secondRead: page.secondRead,
    })),
    doneKeys: decoded.doneKeys,
    closingCandidates: decoded.closingCandidates.map((page): PageRequest => ({
      key: page.key,
      kind: page.kind,
      url: page.url,
      method: page.method,
      contentType: page.contentType,
      body: page.body,
      extraHeaders: page.extraHeaders,
      expectedMime: page.expectedMime,
      bodyMode: page.bodyMode,
      yardCode: page.yardCode,
      slice: page.slice,
      kvCacheKey: page.kvCacheKey,
      carryKey: page.carryKey,
      secondRead: page.secondRead,
    })),
    counts: decoded.counts,
    yardStats: decoded.yardStats,
    unreadableSlices: decoded.unreadableSlices,
    enrichmentDiscrepancies: decoded.enrichmentDiscrepancies,
    guardFailures: decoded.guardFailures,
    transportBlockedYards: decoded.transportBlockedYards,
    discoveredYards: decoded.discoveredYards,
    vehicleParts: decoded.vehicleParts,
    closingVehicleParts: decoded.closingVehicleParts,
    observedVinParts: decoded.observedVinParts,
    receiptParts: decoded.receiptParts,
    carryFingerprints: decoded.carryFingerprints,
    previousBaselineKey: decoded.previousBaselineKey,
    sourceState: decoded.sourceState,
  };
}

// ============================================================================
// 6. Public EngineProgress Operations (OCaml-Style Module Namespace)
// ============================================================================

export const EngineProgress = {
  emptyCounts(): EngineCounts {
    return {
      raw: 0,
      accepted: 0,
      rejected: 0,
      duplicates: 0,
      pagesDone: 0,
      totalBytes: 0,
    };
  },

  writeVehiclePart(
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    entries: readonly StagedVehicleEntry[],
    phaseTag: "opening" | "closing" = "opening",
  ): Effect.Effect<VehiclePartRef, PartStoreError> {
    return Effect.gen(function* () {
      const key = `progress/v1/${scope.day}/${scope.source}/${scope.runId}/vehicles-${phaseTag}-${String(ordinal).padStart(5, "0")}.json.gz`;

      const payload = {
        version: 1 as const,
        ordinal,
        vehicles: entries,
      };

      const written = yield* writeGzippedObject(store, key, JSON.stringify(payload));
      const yardCodes = [...new Set(entries.map((entry) => entry.vehicle.locationCode))].sort();

      return {
        key,
        sha256: written.sha256,
        count: entries.length,
        yardCodes,
      };
    });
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
    return Effect.gen(function* () {
      const key = `progress/v1/${scope.day}/${scope.source}/${scope.runId}/observed-vins-${String(ordinal).padStart(5, "0")}.json.gz`;

      const payload = {
        version: 1 as const,
        ordinal,
        observations,
      };

      const written = yield* writeGzippedObject(store, key, JSON.stringify(payload));

      return {
        key,
        sha256: written.sha256,
        count: observations.length,
      };
    });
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
    return Effect.gen(function* () {
      const key = `progress/v1/${scope.day}/${scope.source}/${scope.runId}/receipts-${String(ordinal).padStart(5, "0")}.json.gz`;

      const payload = {
        version: 1 as const,
        ordinal,
        receipts,
      };

      const written = yield* writeGzippedObject(store, key, JSON.stringify(payload));

      return {
        key,
        sha256: written.sha256,
        count: receipts.length,
      };
    });
  },

  readReceiptPart(
    store: EnginePartStore,
    ref: ReceiptPartRef,
  ): Effect.Effect<readonly CompletedPageReceipt[], PartStoreError> {
    return readGzippedJson(store, ref.key, ref.sha256, ReceiptPartPayloadSchema).pipe(
      Effect.map((decoded) => decoded.receipts),
    );
  },

  /**
   * Serializes cursor state into a single versioned envelope:
   * - <= 64 KiB: inline JSON
   * - > 64 KiB and <= 1 MiB: inline gzip-base64
   * - >= 512 KiB (50% of soft limit): logs a clear warning
   * - > 1 MiB (soft limit): spills compressed cursor state cleanly to R2 (`cursorSpillKey`)
   *   so cursor size NEVER fails a crawl.
   */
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

      const emitWarning = (warning: string) => {
        warnings.push(warning);
        options?.onWarning?.(warning);
      };

      const serialized = JSON.stringify(progress);
      const rawBuffer = new TextEncoder().encode(serialized);
      const rawBytes = rawBuffer.byteLength;

      if (rawBytes <= gzipThresholdBytes) {
        if (rawBytes >= warnBytes) {
          emitWarning(
            `Cursor for ${progress.source} (${progress.runId}) reached ${rawBytes} bytes (>= 50% of ${softLimitBytes}-byte soft limit).`,
          );
        }

        const envelope: EngineCursorEnvelope = {
          encoding: "json-v1",
          rawBytes,
          payload: progress,
        };

        return { envelope, warnings, spilledToR2: false };
      }

      const compressed = new Uint8Array(gzipSync(rawBuffer));
      const compressedBytes = compressed.byteLength;
      const digest = sha256Hex(compressed);
      const base64Data = Buffer.from(compressed).toString("base64");
      const wireBytes = Buffer.byteLength(base64Data, "utf8");

      if (wireBytes >= warnBytes) {
        emitWarning(
          `Cursor for ${progress.source} (${progress.runId}) reached ${wireBytes} wire bytes (${rawBytes} raw bytes, ${compressedBytes} gzip bytes), exceeding 50% warning threshold (${warnBytes} bytes).`,
        );
      }

      if (wireBytes > softLimitBytes) {
        const cursorSpillKey = `progress/v1/${progress.day}/${progress.source}/${progress.runId}/cursor-spill-${digest.slice(0, 12)}.json.gz`;
        yield* store.putBytes(cursorSpillKey, compressed);

        emitWarning(
          `Cursor for ${progress.source} (${progress.runId}) exceeded ${softLimitBytes}-byte soft limit (${wireBytes} wire bytes); spilled cursor state cleanly to R2 at ${cursorSpillKey} without failing crawl.`,
        );

        const envelope: EngineCursorEnvelope = {
          encoding: "r2-spill-v1",
          rawBytes,
          compressedBytes,
          cursorSpillKey,
          sha256: digest,
          source: progress.source,
          day: progress.day,
          runId: progress.runId,
          phase: progress.phase,
          counts: progress.counts,
        };

        return { envelope, warnings, spilledToR2: true };
      }

      const envelope: EngineCursorEnvelope = {
        encoding: "gzip-base64-v1",
        rawBytes,
        compressedBytes,
        wireBytes,
        sha256: digest,
        data: base64Data,
      };

      return { envelope, warnings, spilledToR2: false };
    });
  },

  /**
   * Unpacks any cursor envelope (`json-v1`, `gzip-base64-v1`, or `r2-spill-v1`)
   * and verifies SHA-256 integrity on compressed/spilled payloads.
   */
  unpackCursor(
    envelope: EngineCursorEnvelope,
    store: EnginePartStore,
  ): Effect.Effect<EngineProgressV1, PartStoreError> {
    if (envelope.encoding === "json-v1") {
      return Effect.succeed(envelope.payload);
    }

    if (envelope.encoding === "r2-spill-v1") {
      return readGzippedJson(
        store,
        envelope.cursorSpillKey,
        envelope.sha256,
        EngineProgressPayloadSchema,
      ).pipe(Effect.map(normalizeProgress));
    }

    return Effect.gen(function* () {
      const compressed = new Uint8Array(Buffer.from(envelope.data, "base64"));
      const actualSha256 = sha256Hex(compressed);

      if (actualSha256 !== envelope.sha256) {
        return yield* new PartStoreError({
          key: "cursor:gzip-base64-v1",
          operation: "integrity",
          message: `Cursor SHA-256 mismatch: expected ${envelope.sha256}, got ${actualSha256}.`,
        });
      }

      const jsonText = yield* Effect.try({
        try: () => new TextDecoder().decode(gunzipSync(compressed)),
        catch: (cause) =>
          new PartStoreError({
            key: "cursor:gzip-base64-v1",
            operation: "decode",
            message: `Failed to gunzip inline cursor: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(EngineProgressPayloadSchema),
      )(jsonText).pipe(
        Effect.mapError(
          (cause) =>
            new PartStoreError({
              key: "cursor:gzip-base64-v1",
              operation: "decode",
              message: `Failed to decode inline cursor payload: ${String(cause)}`,
            }),
        ),
      );

      return normalizeProgress(decoded);
    });
  },

  saveCarryBaseline(
    store: EnginePartStore,
    scope: RunKeyScope,
    entries: readonly CarryFingerprint[],
  ): Effect.Effect<{ readonly key: string; readonly sha256: string }, PartStoreError> {
    return Effect.gen(function* () {
      const key = `baseline/v1/${scope.source}/${scope.day}/${scope.runId}.json.gz`;

      const written = yield* writeGzippedObject(
        store,
        key,
        JSON.stringify({ version: 1, entries }),
      );

      return { key, sha256: written.sha256 };
    });
  },

  loadCarryBaseline(
    store: EnginePartStore,
    key: string,
  ): Effect.Effect<
    ReadonlyMap<string, { readonly hash: string; readonly count: number }>,
    PartStoreError
  > {
    return Effect.gen(function* () {
      const existing = yield* store.getBytes(key);

      if (existing === null) return new Map();
      const decoded = yield* readGzippedJson(store, key, null, CarryBaselinePayloadSchema);
      const map = new Map<string, { readonly hash: string; readonly count: number }>();

      for (const entry of decoded.entries) {
        map.set(entry.key, { hash: entry.hash, count: entry.count });
      }

      return map;
    });
  },

  writeKvEntry(
    store: EnginePartStore,
    source: IngestionSource,
    cacheKey: string,
    value: JsonRecord,
    expiresAt: number,
  ): Effect.Effect<void, PartStoreError> {
    return Effect.gen(function* () {
      const keyHash = sha256Hex(new TextEncoder().encode(cacheKey));
      const storageKey = `kv/v1/${source}/${keyHash}.json.gz`;

      const encoded = encodeGzipJson({
        version: 1,
        expiresAt,
        value,
      });

      yield* store.putBytes(storageKey, encoded.compressed);
    });
  },

  readKvEntry(
    store: EnginePartStore,
    source: IngestionSource,
    cacheKey: string,
    nowMs: number,
  ): Effect.Effect<JsonRecord | null, PartStoreError> {
    return Effect.gen(function* () {
      const keyHash = sha256Hex(new TextEncoder().encode(cacheKey));
      const storageKey = `kv/v1/${source}/${keyHash}.json.gz`;
      const bytes = yield* store.getBytes(storageKey);

      if (bytes === null) return null;
      const envelope = yield* readGzippedJson(store, storageKey, null, KvEnvelopeSchema);

      if (nowMs >= envelope.expiresAt) return null;

      return envelope.value;
    });
  },
} as const;
