import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import { CensusKeptYard, CensusVehicle, CensusYard } from "../publication/contracts.ts";

const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const IngestionDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));

export const IngestionSourceDay = Schema.Struct({
  source: IngestionSource,
  day: IngestionDay,
  attempts: natural,
  failedAttempts: Schema.optionalKey(natural),
  published: Schema.Boolean,
  validationRejected: Schema.Boolean,
  lastStartedAt: Schema.NullOr(natural),
  lastCompletedAt: Schema.NullOr(natural),
  lastRunId: Schema.NullOr(Schema.NonEmptyString),
  lastError: Schema.NullOr(Schema.String),
});

export type IngestionSourceDay = typeof IngestionSourceDay.Type;

const BatchContinuation = Schema.Struct({
  id: Schema.NonEmptyString,
  offset: Schema.Int.check(Schema.isGreaterThan(0)),
});

const ChunkRecordingOption = Schema.Struct({
  enabled: Schema.Boolean,
  chunkSeq: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const KernelUsageEvent = Schema.Struct({
  id: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
  mode: Schema.Literals(["headless", "headful"]),
  startedAt: natural,
  endedAt: Schema.NullOr(natural),
});

export type KernelUsageEvent = typeof KernelUsageEvent.Type;

export const AutorecyclerOrgGeoRecord = Schema.Struct({
  orgLookup: Schema.NonEmptyString,
  lat: Schema.Finite,
  lng: Schema.Finite,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  address: Schema.optionalKey(Schema.String),
});

export type AutorecyclerOrgGeoRecord = typeof AutorecyclerOrgGeoRecord.Type;

export const WeberbrothersDetailCacheEntry = Schema.Struct({
  expiresAt: natural,
  record: Schema.Unknown,
});

export type WeberbrothersDetailCacheEntry = typeof WeberbrothersDetailCacheEntry.Type;

export const WeberbrothersDetailCacheMap = Schema.Record(
  Schema.NonEmptyString,
  WeberbrothersDetailCacheEntry,
);

export type WeberbrothersDetailCacheMap = typeof WeberbrothersDetailCacheMap.Type;

export const ChunkRequest = Schema.Struct({
  source: IngestionSource,
  urgiisTenantCode: Schema.optionalKey(Schema.NonEmptyString),
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  smoke: Schema.optionalKey(Schema.Boolean),
  cursor: Schema.optionalKey(Schema.Unknown),
  checkpointState: Schema.optionalKey(Schema.Unknown),
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
  previousCursor: Schema.optionalKey(Schema.Unknown),
  sourceContext: Schema.optionalKey(Schema.Unknown),
  batchContinuation: Schema.optionalKey(BatchContinuation),
  recording: Schema.optionalKey(ChunkRecordingOption),
});

export type ChunkRequest = typeof ChunkRequest.Type;

/**
 * `observedVins` location of a listed VIN whose row named no yard and whose chunk
 * reported none. scripts/ingestion-container/server.ts sends the same value.
 */
export const UNPLACED_LOCATION = "*";

export const ChunkYardIssue = Schema.Struct({
  code: Schema.NonEmptyString,
  disposition: Schema.Literals(["blocked", "preserved"]),
  reason: Schema.NonEmptyString,
});

export type ChunkYardIssue = typeof ChunkYardIssue.Type;

export const UrgiisPreservedModels = Schema.Struct({
  code: Schema.NonEmptyString,
  unreadableModels: Schema.NonEmptyArray(Schema.NonEmptyString),
  readModels: Schema.Array(
    Schema.Struct({
      make: Schema.NonEmptyString,
      model: Schema.NonEmptyString,
    }),
  ),
});

export type UrgiisPreservedModels = typeof UrgiisPreservedModels.Type;

export const ChunkDeferralDiagnostic = Schema.Struct({
  status: Schema.Union([Schema.Int, Schema.Literal("timeout")]),
  retryAfter: Schema.NullOr(Schema.String),
  elapsedMs: natural,
  kind: Schema.optionalKey(Schema.Literals(["refusal", "transient"])),
  message: Schema.optionalKey(Schema.String),
});

export type ChunkDeferralDiagnostic = typeof ChunkDeferralDiagnostic.Type;

/** One yard's reads through the Kernel yard reader, for one chunk or added up. */
export const YardRead = Schema.Struct({
  host: Schema.NonEmptyString,
  /** Whether the yard opened; null while it stayed open from an earlier chunk. */
  opened: Schema.NullOr(Schema.Boolean),
  opens: natural,
  pages: natural,
  seconds: natural,
  usd: Schema.Finite,
});

export type YardRead = typeof YardRead.Type;

/** An accepted yard whose contact details were compared; no changes means they match ours. */
const ChunkContactCheck = Schema.Struct({
  yard: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  changes: Schema.Array(
    Schema.Struct({
      field: Schema.Literals([
        "address",
        "city",
        "state",
        "postalCode",
        "phone",
        "email",
        "mapUrl",
      ]),
      ours: Schema.String,
      theirs: Schema.String,
    }),
  ),
});

export type ChunkContactCheck = typeof ChunkContactCheck.Type;

export const ChunkResponse = Schema.Struct({
  source: IngestionSource,
  status: Schema.Literals(["paused", "complete", "failed"]),
  terminal: Schema.Boolean,
  cursor: Schema.Unknown,
  pagesProcessed: natural,
  raw: natural,
  processed: natural,
  rejected: natural,
  duplicateVehicles: natural,
  vehicles: Schema.Array(CensusVehicle),
  yards: Schema.Array(CensusYard),
  observedVins: Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      locationCode: Schema.NonEmptyString,
    }),
  ),
  errors: Schema.Array(Schema.String),
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  yardIssues: Schema.optionalKey(Schema.Array(ChunkYardIssue)),
  yardReads: Schema.optionalKey(Schema.Array(YardRead)),
  keptYards: Schema.optionalKey(Schema.Array(CensusKeptYard)),
  contactChecks: Schema.optionalKey(Schema.Array(ChunkContactCheck)),
  preservedModels: Schema.optionalKey(Schema.Array(UrgiisPreservedModels)),
  deferral: Schema.optionalKey(ChunkDeferralDiagnostic),
  checkpointState: Schema.optionalKey(Schema.Unknown),
  checkpointStatePath: Schema.optionalKey(Schema.NonEmptyString),
  kernelUsageEvents: Schema.optionalKey(Schema.Array(KernelUsageEvent)),
  autorecyclerOrgGeoUpdates: Schema.optionalKey(Schema.Array(AutorecyclerOrgGeoRecord)),
  weberbrothersDetailUpdates: Schema.optionalKey(WeberbrothersDetailCacheMap),
  restart: Schema.optionalKey(Schema.Boolean),
  failureKind: Schema.optionalKey(Schema.Literals(["deterministic", "transient"])),
  retryAfterMs: Schema.optionalKey(natural),
  batchContinuation: Schema.optionalKey(BatchContinuation),
});

export type ChunkResponse = typeof ChunkResponse.Type;

export const SourceRunOutcome = Schema.Struct({
  source: IngestionSource,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  status: Schema.Literals([
    "published",
    "rejected",
    "held",
    "paused_source",
    "already_published",
    "missing_baseline",
    "not_due",
  ]),
  accepted: Schema.optionalKey(natural),
  observed: Schema.optionalKey(natural),
  yards: Schema.optionalKey(natural),
  error: Schema.optionalKey(Schema.String),
});

export type SourceRunOutcome = typeof SourceRunOutcome.Type;
