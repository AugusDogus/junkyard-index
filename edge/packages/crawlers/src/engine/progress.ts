import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  CensusVehicle,
  IngestionSource,
  PageRequest,
  RosterEnrichmentDiscrepancy,
  YardDefinition,
  type IngestionDay,
  type JsonValue,
} from "./public.ts";

export const ENGINE_PROGRESS_R2_PREFIX = "engine-progress/v1";
export const YARD_PART_KEY = "__yard__";

export class PartStoreError extends Schema.TaggedError<PartStoreError>()("PartStoreError", {
  key: Schema.String,
  operation: Schema.Literals(["get", "put", "missing", "decode", "integrity", "ownership"]),
  message: Schema.String,
}) {}

export interface EnginePartStore {
  readonly putBytes: (key: string, bytes: Uint8Array) => Effect.Effect<void, PartStoreError>;
  readonly getBytes: (key: string) => Effect.Effect<Uint8Array | null, PartStoreError>;
}

const nonEmpty = Schema.NonEmptyString;
const nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const nullStr = Schema.NullOr(Schema.String);

const StagedVehicleEntrySchema = Schema.Struct({
  identityKey: nonEmpty,
  pageKey: nonEmpty,
  partKey: nonEmpty,
  vehicle: CensusVehicle,
});

export type StagedVehicleEntry = typeof StagedVehicleEntrySchema.Type;

const PhotoMirrorRequestSchema = Schema.Struct({
  sourceUrl: nonEmpty,
});

const PhotoCircuitStateSchema = Schema.Struct({
  consecutiveFailures: nat,
  tripped: Schema.Boolean,
});

export type PhotoCircuitState = typeof PhotoCircuitStateSchema.Type;

const PendingPhotoMirrorEntrySchema = Schema.Struct({
  identityKey: nonEmpty,
  pageKey: nonEmpty,
  partKey: nonEmpty,
  vehicle: CensusVehicle,
  photoMirror: PhotoMirrorRequestSchema,
});

export type PendingPhotoMirrorEntry = typeof PendingPhotoMirrorEntrySchema.Type;

const VehiclePartRefSchema = Schema.Struct({
  key: nonEmpty,
  sha256,
  count: nat,
  yardCodes: Schema.Array(nonEmpty),
});

export type VehiclePartRef = typeof VehiclePartRefSchema.Type;

const EngineCountsSchema = Schema.Struct({
  raw: nat,
  accepted: nat,
  rejected: nat,
  duplicates: nat,
  pagesDone: nat,
  totalBytes: nat,
});

export type EngineCounts = typeof EngineCountsSchema.Type;

const PartRecordSchema = Schema.Struct({
  yardCode: nonEmpty,
  partKey: nonEmpty,
  make: nullStr,
  model: nullStr,
  pagesCompleted: nat,
  crossSliceObserved: nat,
  rejectedOrBadRows: nat,
  claimedTotal: Schema.NullOr(nat),
  failedOrIncomplete: Schema.Boolean,
  emptyUnconfirmed: Schema.Boolean,
  pageTotalFailed: Schema.Boolean,
  confirmedEmpty: Schema.Boolean,
  reason: nullStr,
});

export type PartRecord = typeof PartRecordSchema.Type;

const BadRowRecordSchema = Schema.Struct({
  yardCode: nonEmpty,
  partKey: nonEmpty,
  vin: nullStr,
  stockNumber: nullStr,
  reason: Schema.String,
  detailsUrl: Schema.optionalKey(nullStr),
  extraVins: Schema.optionalKey(Schema.Array(nonEmpty)),
});

export type BadRowRecord = typeof BadRowRecordSchema.Type;

const HeldYardSchema = Schema.Struct({
  yardCode: nonEmpty,
  reason: Schema.Literals([
    "owner-or-config-changed",
    "transport-blocked",
    "unreadable-opening",
    "below-minimum-floor",
    "claimed-total-mismatch",
  ]),
  detail: Schema.String,
});

export type HeldYardRecord = typeof HeldYardSchema.Type;

const ContactFindingSchema = Schema.Struct({
  yardCode: nonEmpty,
  field: Schema.Literals(["address", "city", "state", "postalCode", "phone", "email", "mapUrl"]),
  change: Schema.NullOr(Schema.Struct({ ours: Schema.String, theirs: Schema.String })),
});

const SyntheticFactsSchema = Schema.Struct({
  ymm: Schema.String,
  row: nullStr,
  availableDate: nullStr,
});

export type SyntheticFacts = typeof SyntheticFactsSchema.Type;

const EngineProgressPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: nonEmpty,
  startedAt: nat,
  lifetimeExpiresAt: nat,
  restartsThisAttempt: nat,
  retryLaterCount: nat,
  waiting: Schema.Array(PageRequest),
  doneKeys: Schema.Array(nonEmpty),
  pageAttempts: Schema.Record(Schema.String, nat),
  originChallengeDeferrals: Schema.optionalKey(Schema.Record(Schema.String, nat)),
  counts: EngineCountsSchema,
  sourceClaimedTotal: Schema.NullOr(nat),
  partRecords: Schema.Array(PartRecordSchema),
  badRows: Schema.Array(BadRowRecordSchema),
  enrichmentDiscrepancies: Schema.Array(RosterEnrichmentDiscrepancy),
  heldYards: Schema.Array(HeldYardSchema),
  contactFindings: Schema.optionalKey(Schema.Array(ContactFindingSchema)),
  duplicateYardIds: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(SyntheticFactsSchema)),
  ),
  duplicatesByYard: Schema.optionalKey(Schema.Record(Schema.String, nat)),
  discoveredYards: Schema.Array(YardDefinition),
  vehicleParts: Schema.Array(VehiclePartRefSchema),
  pendingPhotoMirrors: Schema.optionalKey(Schema.Array(PendingPhotoMirrorEntrySchema)),
  photoCircuitByKey: Schema.optionalKey(Schema.Record(Schema.String, PhotoCircuitStateSchema)),
  lastRequestFinishedAtByLane: Schema.optionalKey(Schema.Record(Schema.String, nat)),
  originRequestTimes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(nat))),
  originConsecutiveRateLimits: Schema.optionalKey(Schema.Record(Schema.String, nat)),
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
  readonly compressedBytes: number;
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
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
    const compressed = new Uint8Array(gzipSync(new TextEncoder().encode(json)));
    const digest = sha256Hex(compressed);
    const key = `${ENGINE_PROGRESS_R2_PREFIX}/${scope.day}/${scope.source}/${scope.runId}/${namePrefix}-${digest.slice(0, 12)}.json.gz`;
    yield* store.putBytes(key, compressed);

    return { key, sha256: digest, compressedBytes: compressed.byteLength };
  });
}

function readGzipped<S extends Schema.Top & { readonly DecodingServices: never }>(
  store: EnginePartStore,
  key: string,
  expectedSha256: string,
  schema: S,
): Effect.Effect<S["Type"], PartStoreError> {
  return Effect.gen(function* () {
    const compressed = yield* store.getBytes(key);

    if (compressed === null) return yield* storeErr(key, "missing", `Missing R2 object at ${key}.`);

    if (sha256Hex(compressed) !== expectedSha256)
      return yield* storeErr(key, "integrity", `SHA-256 mismatch for ${key}.`);

    const text = yield* Effect.try({
      try: () => new TextDecoder().decode(gunzipSync(compressed)),
      catch: (e) => storeErr(key, "decode", `Failed to gunzip ${key}: ${String(e)}`),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError((e) => storeErr(key, "decode", `Failed to decode ${key}: ${String(e)}`)),
    );
  });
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
  ): Effect.Effect<VehiclePartRef, PartStoreError> =>
    putGzipped(
      store,
      scope,
      `vehicles-${String(ordinal).padStart(5, "0")}`,
      JSON.stringify({ version: 1, ordinal, items: entries }),
    ).pipe(
      Effect.map(({ key, sha256: digest }) => ({
        key,
        sha256: digest,
        count: entries.length,
        yardCodes: [...new Set(entries.map((e) => e.vehicle.locationCode))].sort(),
      })),
    ),

  readVehiclePart: (store: EnginePartStore, ref: VehiclePartRef) =>
    readGzipped(
      store,
      ref.key,
      ref.sha256,
      Schema.Struct({
        version: Schema.Literal(1),
        ordinal: nat,
        items: Schema.Array(StagedVehicleEntrySchema),
      }),
    ).pipe(Effect.map((d) => d.items)),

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

      const saved = yield* putGzipped(
        store,
        { source: progress.source, day: progress.day, runId: progress.runId },
        "cursor",
        JSON.stringify(progress),
      );

      const exceededSoftLimit = saved.compressedBytes > softLimit;

      if (saved.compressedBytes >= warnBytes) {
        options?.onWarning?.(
          exceededSoftLimit
            ? `Cursor payload exceeded ${softLimit}-byte soft limit; stored in R2 at ${saved.key}.`
            : `Cursor payload for ${progress.source} (${progress.runId}) reached ${saved.compressedBytes} compressed bytes.`,
        );
      }

      const envelope: EngineCursorEnvelope = {
        version: 1,
        cursorKey: saved.key,
        sha256: saved.sha256,
        compressedBytes: saved.compressedBytes,
        source: progress.source,
        day: progress.day,
        runId: progress.runId,
        counts: progress.counts,
      };

      return { envelope, exceededSoftLimit };
    });
  },

  unpackCursor(
    envelope: EngineCursorEnvelope,
    store: EnginePartStore,
    expected?: { readonly source: IngestionSource; readonly runId: string },
  ): Effect.Effect<EngineProgressV1, PartStoreError> {
    return Effect.gen(function* () {
      const checkOwner = (actual: { readonly source: IngestionSource; readonly runId: string }) =>
        expected !== undefined &&
        (actual.source !== expected.source || actual.runId !== expected.runId)
          ? Effect.fail(
              storeErr(
                envelope.cursorKey,
                "ownership",
                `Cursor belongs to ${actual.source}/${actual.runId}, not ${expected.source}/${expected.runId}.`,
              ),
            )
          : Effect.void;

      yield* checkOwner(envelope);

      const decoded = yield* readGzipped(
        store,
        envelope.cursorKey,
        envelope.sha256,
        EngineProgressPayloadSchema,
      );

      yield* checkOwner(decoded);

      // SAFETY: EngineProgressPayloadSchema validated exact YYYY-MM-DD day format.
      return { ...decoded, day: decoded.day as IngestionDay };
    });
  },
} as const;
