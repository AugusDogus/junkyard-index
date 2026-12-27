import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  CensusVehicle,
  IngestionSource,
  PageKind,
  PageRequest,
  RosterEnrichmentDiscrepancy,
  YardDefinition,
  YardGuardFailure,
  type IngestionDay,
  type JsonValue,
} from "./public.ts";

/**
 * Ephemeral R2 prefix for unified crawler engine parts and cursors.
 * Add a 7-day Age lifecycle rule alongside `HANDOFF_SNAPSHOTS_LIFECYCLE_RULES`
 * in `edge/apps/hosted/cloud/src/ingestion-worker.ts` when wiring live sources.
 */
export const ENGINE_PROGRESS_R2_PREFIX = "engine-progress/v1";

/** Default partKey representing yard-level / unsliced completeness. */
export const YARD_PART_KEY = "__yard__";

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

const nonEmpty = Schema.NonEmptyString;
const nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const nullStr = Schema.NullOr(Schema.String);
const nullNat = Schema.NullOr(nat);

const CompletedPageReceiptSchema = Schema.Struct({
  key: nonEmpty,
  kind: PageKind,
  yardCode: nullStr,
  sliceKey: nullStr,
  requestSha256: sha256,
  bodySha256: sha256,
  bytes: nat,
  rowCount: nat,
  claimedTotal: nullNat,
  status: Schema.Int,
  cfCacheStatus: nullStr,
  ageSeconds: nullNat,
  completedAt: nat,
});

export type CompletedPageReceipt = typeof CompletedPageReceiptSchema.Type;

const ObservedVinEntrySchema = Schema.Struct({
  vin: nonEmpty,
  yardCode: nonEmpty,
  identityKey: Schema.String,
  partKey: Schema.optionalKey(nullStr),
  accepted: Schema.Boolean,
  rejectionReason: nullStr,
});

export type ObservedVinEntry = typeof ObservedVinEntrySchema.Type;

const StagedVehicleEntrySchema = Schema.Struct({
  identityKey: nonEmpty,
  pageKey: nonEmpty,
  partKey: nonEmpty,
  vehicle: CensusVehicle,
});

export type StagedVehicleEntry = typeof StagedVehicleEntrySchema.Type;

const partItemsSchema = <S extends Schema.Top & { readonly DecodingServices: never }>(item: S) =>
  Schema.Struct({ version: Schema.Literal(1), ordinal: nat, items: Schema.Array(item) });

const VehiclePartRefSchema = Schema.Struct({
  key: nonEmpty,
  sha256,
  count: nat,
  yardCodes: Schema.Array(nonEmpty),
});

export type VehiclePartRef = typeof VehiclePartRefSchema.Type;

const CountedPartRefSchema = Schema.Struct({ key: nonEmpty, sha256, count: nat });

export type ObservedVinPartRef = typeof CountedPartRefSchema.Type;

export type ReceiptPartRef = typeof CountedPartRefSchema.Type;

const EngineCountsSchema = Schema.Struct({
  raw: nat,
  accepted: nat,
  rejected: nat,
  duplicates: nat,
  pagesDone: nat,
  totalBytes: nat,
});

export type EngineCounts = typeof EngineCountsSchema.Type;

const PartCompletenessSchema = Schema.Struct({
  yardCode: nonEmpty,
  partKey: nonEmpty,
  make: nullStr,
  model: nullStr,
  pagesCompleted: nat,
  listingPages: nat,
  observedRows: nat,
  crossSliceObserved: nat,
  rejectedOrBadRows: nat,
  claimedTotal: nullNat,
  closingClaimedTotal: nullNat,
  failedOrIncomplete: Schema.Boolean,
  emptyUnconfirmed: Schema.Boolean,
  pageTotalFailed: Schema.Boolean,
  pageTotalShortfall: Schema.Boolean,
  ambiguousJoin: Schema.Boolean,
  confirmedEmpty: Schema.Boolean,
  confirmedEmptyClosing: Schema.Boolean,
  sawLastPage: Schema.Boolean,
  sawLastPageClosing: Schema.Boolean,
  closingBlankOrUnreadable: Schema.Boolean,
  truncated: Schema.Boolean,
  reason: nullStr,
});

export type PartCompletenessRecord = typeof PartCompletenessSchema.Type;

const TransportBlockedYardSchema = Schema.Struct({
  yardCode: nonEmpty,
  reason: Schema.Literals(["transport-blocked", "unreadable-opening"]),
  detail: Schema.String,
});

export type TransportBlockedYard = typeof TransportBlockedYardSchema.Type;

const BadRowRecordSchema = Schema.Struct({
  yardCode: nonEmpty,
  partKey: nonEmpty,
  vin: nullStr,
  stockNumber: nullStr,
  partialVin: nullStr,
  year: Schema.NullOr(Schema.Int),
  make: nullStr,
  model: nullStr,
  reason: Schema.String,
});

export type BadRowRecord = typeof BadRowRecordSchema.Type;

const EngineProgressPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: nonEmpty,
  startedAt: nat,
  lifetimeExpiresAt: nat,
  restartsThisAttempt: nat,
  retryLaterCount: nat,
  phase: Schema.Literals(["opening", "crawling", "closing", "complete"]),
  waiting: Schema.Array(PageRequest),
  doneKeys: Schema.Array(nonEmpty),
  pageAttempts: Schema.Record(Schema.String, nat),
  closingCandidates: Schema.Array(PageRequest),
  closingFailedPageKeys: Schema.Array(nonEmpty),
  counts: EngineCountsSchema,
  sourceClaimedTotal: nullNat,
  closingSourceClaimedTotal: Schema.optionalKey(nullNat),
  partRecords: Schema.Array(PartCompletenessSchema),
  badRows: Schema.optionalKey(Schema.Array(BadRowRecordSchema)),
  enrichmentDiscrepancies: Schema.Array(RosterEnrichmentDiscrepancy),
  closingEnrichmentDiscrepancies: Schema.Array(RosterEnrichmentDiscrepancy),
  guardFailures: Schema.Array(YardGuardFailure),
  transportBlockedYards: Schema.Array(TransportBlockedYardSchema),
  discoveredYards: Schema.Array(YardDefinition),
  vehicleParts: Schema.Array(VehiclePartRefSchema),
  closingVehicleParts: Schema.Array(VehiclePartRefSchema),
  observedVinParts: Schema.Array(CountedPartRefSchema),
  receiptParts: Schema.Array(CountedPartRefSchema),
  sourceState: Schema.optionalKey(Schema.Json),
});

export type EngineProgressV1<TState extends JsonValue | undefined = JsonValue | undefined> = Omit<
  typeof EngineProgressPayloadSchema.Type,
  "day" | "sourceState"
> & {
  readonly day: IngestionDay;
  readonly sourceState?: TState | undefined;
};

export interface EngineCursorEnvelope {
  readonly version: 1;
  readonly cursorKey: string;
  readonly sha256: string;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly phase: EngineProgressV1["phase"];
  readonly lifetime: {
    readonly startedAt: number;
    readonly lifetimeExpiresAt: number;
    readonly restartsThisAttempt: number;
  };
  readonly counts: EngineCounts;
}

export interface RunKeyScope {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const storeErr = (key: string, operation: PartStoreError["operation"], message: string) =>
  new PartStoreError({ key, operation, message });

function putGzipped(store: EnginePartStore, scope: RunKeyScope, namePrefix: string, json: string) {
  return Effect.gen(function* () {
    const raw = new TextEncoder().encode(json);
    const compressed = new Uint8Array(gzipSync(raw));
    const digest = sha256Hex(compressed);
    const key = `${ENGINE_PROGRESS_R2_PREFIX}/${scope.day}/${scope.source}/${scope.runId}/${namePrefix}-${digest.slice(0, 12)}.json.gz`;
    yield* store.putBytes(key, compressed);

    return {
      key,
      sha256: digest,
      rawBytes: raw.byteLength,
      compressedBytes: compressed.byteLength,
    };
  });
}

function writePart<T>(
  store: EnginePartStore,
  scope: RunKeyScope,
  prefix: string,
  ordinal: number,
  items: readonly T[],
) {
  return putGzipped(
    store,
    scope,
    `${prefix}-${String(ordinal).padStart(5, "0")}`,
    JSON.stringify({ version: 1, ordinal, items }),
  ).pipe(Effect.map(({ key, sha256: digest }) => ({ key, sha256: digest, count: items.length })));
}

function readGzipped<S extends Schema.Top & { readonly DecodingServices: never }>(
  store: EnginePartStore,
  key: string,
  expectedSha256: string,
  schema: S,
): Effect.Effect<S["Type"], PartStoreError> {
  return Effect.gen(function* () {
    const compressed = yield* store.getBytes(key);

    if (compressed === null) return yield* storeErr(key, "get", `Missing R2 object at ${key}.`);

    const actual = sha256Hex(compressed);

    if (actual !== expectedSha256) {
      return yield* storeErr(key, "integrity", `SHA-256 mismatch for ${key}.`);
    }

    const text = yield* Effect.try({
      try: () => new TextDecoder().decode(gunzipSync(compressed)),
      catch: (e) => storeErr(key, "decode", `Failed to gunzip ${key}: ${String(e)}`),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError((e) => storeErr(key, "decode", `Failed to decode ${key}: ${String(e)}`)),
    );
  });
}

function readPart<S extends Schema.Top & { readonly DecodingServices: never }>(
  store: EnginePartStore,
  ref: { readonly key: string; readonly sha256: string },
  schema: S,
) {
  return readGzipped(store, ref.key, ref.sha256, partItemsSchema(schema)).pipe(
    Effect.map((d) => d.items),
  );
}

function assertOwner(
  key: string,
  actual: { readonly source: IngestionSource; readonly runId: string },
  expected?: { readonly source: IngestionSource; readonly runId: string },
): Effect.Effect<void, PartStoreError> {
  return expected !== undefined &&
    (actual.source !== expected.source || actual.runId !== expected.runId)
    ? Effect.fail(
        storeErr(
          key,
          "ownership",
          `Cursor belongs to ${actual.source}/${actual.runId}, not ${expected.source}/${expected.runId}.`,
        ),
      )
    : Effect.void;
}

export const EngineProgress = {
  emptyCounts: (): EngineCounts => ({
    raw: 0,
    accepted: 0,
    rejected: 0,
    duplicates: 0,
    pagesDone: 0,
    totalBytes: 0,
  }),

  writeVehiclePart: (
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    entries: readonly StagedVehicleEntry[],
    phaseTag: "opening" | "closing" = "opening",
  ): Effect.Effect<VehiclePartRef, PartStoreError> =>
    writePart(store, scope, `vehicles-${phaseTag}`, ordinal, entries).pipe(
      Effect.map((w) => ({
        ...w,
        yardCodes: [...new Set(entries.map((e) => e.vehicle.locationCode))].sort(),
      })),
    ),

  readVehiclePart: (store: EnginePartStore, ref: VehiclePartRef) =>
    readPart(store, ref, StagedVehicleEntrySchema),

  writeObservedVinPart: (
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    items: readonly ObservedVinEntry[],
  ): Effect.Effect<ObservedVinPartRef, PartStoreError> =>
    writePart(store, scope, "observed-vins", ordinal, items),

  readObservedVinPart: (store: EnginePartStore, ref: ObservedVinPartRef) =>
    readPart(store, ref, ObservedVinEntrySchema),

  writeReceiptPart: (
    store: EnginePartStore,
    scope: RunKeyScope,
    ordinal: number,
    items: readonly CompletedPageReceipt[],
  ): Effect.Effect<ReceiptPartRef, PartStoreError> =>
    writePart(store, scope, "receipts", ordinal, items),

  readReceiptPart: (store: EnginePartStore, ref: ReceiptPartRef) =>
    readPart(store, ref, CompletedPageReceiptSchema),

  packCursor<TState extends JsonValue | undefined>(
    progress: EngineProgressV1<TState>,
    store: EnginePartStore,
    options?: {
      readonly warnBytes?: number | undefined;
      readonly softLimitBytes?: number | undefined;
      readonly onWarning?: ((warning: string) => void) | undefined;
    },
  ) {
    return Effect.gen(function* () {
      const warnBytes = options?.warnBytes ?? ENGINE_LIMITS.cursorWarnBytes;
      const softLimit = options?.softLimitBytes ?? ENGINE_LIMITS.cursorSoftLimitBytes;
      const warnings: string[] = [];

      const warn = (msg: string) => {
        warnings.push(msg);
        options?.onWarning?.(msg);
      };

      const saved = yield* putGzipped(
        store,
        { source: progress.source, day: progress.day, runId: progress.runId },
        "cursor",
        JSON.stringify(progress),
      );

      if (saved.compressedBytes >= warnBytes) {
        warn(
          `Cursor payload for ${progress.source} (${progress.runId}) reached ${saved.compressedBytes} compressed bytes (warning threshold ${warnBytes} bytes).`,
        );
      }

      const exceededSoftLimit = saved.compressedBytes > softLimit;

      if (exceededSoftLimit) {
        warn(
          `Cursor payload for ${progress.source} (${progress.runId}) exceeded ${softLimit}-byte soft limit; stored safely in R2 at ${saved.key}.`,
        );
      }

      const envelope: EngineCursorEnvelope = {
        version: 1,
        cursorKey: saved.key,
        sha256: saved.sha256,
        rawBytes: saved.rawBytes,
        compressedBytes: saved.compressedBytes,
        source: progress.source,
        day: progress.day,
        runId: progress.runId,
        phase: progress.phase,
        lifetime: {
          startedAt: progress.startedAt,
          lifetimeExpiresAt: progress.lifetimeExpiresAt,
          restartsThisAttempt: progress.restartsThisAttempt,
        },
        counts: progress.counts,
      };

      return { envelope, warnings, exceededSoftLimit };
    });
  },

  unpackCursor(
    envelope: EngineCursorEnvelope,
    store: EnginePartStore,
    expected?: { readonly source: IngestionSource; readonly runId: string },
  ): Effect.Effect<EngineProgressV1, PartStoreError> {
    return Effect.gen(function* () {
      yield* assertOwner(envelope.cursorKey, envelope, expected);

      const decoded = yield* readGzipped(
        store,
        envelope.cursorKey,
        envelope.sha256,
        EngineProgressPayloadSchema,
      );

      yield* assertOwner(envelope.cursorKey, decoded, expected);

      // SAFETY: EngineProgressPayloadSchema validated exact YYYY-MM-DD day format.
      return { ...decoded, day: decoded.day as IngestionDay };
    });
  },
} as const;
