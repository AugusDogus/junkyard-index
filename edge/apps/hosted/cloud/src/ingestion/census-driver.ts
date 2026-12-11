import { createHash } from "node:crypto";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Clock, Effect, Result } from "effect";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import type {
  CensusIdentity,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import type { ChunkRequest, IngestionDay, SourceRunOutcome } from "./contracts.ts";
import type { ChunkRunner } from "./container-client.ts";
import {
  ensureSourceBaseline,
  isSourcePublishedForDay,
  listKnownSourceYards,
  readPausedSourceSet,
  recordAttemptFailed,
  recordAttemptPublished,
  recordAttemptStart,
} from "./day-store.ts";

const MAX_VEHICLES_PER_PART = 1000;
const MAX_CHUNKS_PER_RUN = 250;

function closureDigest(params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly parts: readonly string[];
}): string {
  return createHash("sha256").update(JSON.stringify(params)).digest("hex");
}

function buildCensusParts(params: {
  readonly yards: readonly CensusYard[];
  readonly vehicles: readonly CensusVehicle[];
  readonly extraObserved: readonly { readonly vin: string; readonly locationCode: string }[];
  readonly raw: number;
  readonly processed: number;
  readonly rejected: number;
  readonly reportedDuplicates: number;
}): [CensusPart, ...CensusPart[]] {
  const parts: CensusPart[] = [];
  const totalSlices = Math.max(1, Math.ceil(params.vehicles.length / MAX_VEHICLES_PER_PART));

  const totalProcessed = Math.max(params.processed, params.vehicles.length + params.rejected);
  const totalRaw = Math.max(params.raw, totalProcessed);
  const extraProcessed = totalProcessed - params.vehicles.length;
  const extraRaw = totalRaw - totalProcessed;

  for (let ordinal = 0; ordinal < totalSlices; ordinal += 1) {
    const slice = params.vehicles.slice(
      ordinal * MAX_VEHICLES_PER_PART,
      (ordinal + 1) * MAX_VEHICLES_PER_PART,
    );

    const observedMap = new Map<string, { vin: string; locationCode: string }>();

    for (const vehicle of slice) {
      observedMap.set(`${vehicle.locationCode}\0${vehicle.vin}`, {
        vin: vehicle.vin,
        locationCode: vehicle.locationCode,
      });
    }

    if (ordinal === 0) {
      for (const obs of params.extraObserved) {
        observedMap.set(`${obs.locationCode}\0${obs.vin}`, {
          vin: obs.vin,
          locationCode: obs.locationCode,
        });
      }
    }

    const partProcessed = slice.length + (ordinal === 0 ? extraProcessed : 0);
    const partRaw = partProcessed + (ordinal === 0 ? extraRaw : 0);

    const basePart: CensusPart = {
      ordinal,
      yards: ordinal === 0 ? [...params.yards] : [],
      vehicles: [...slice],
      observed: [...observedMap.values()],
      raw: partRaw,
      processed: partProcessed,
      rejected: ordinal === 0 ? params.rejected : 0,
    };

    const part: CensusPart =
      ordinal === 0 && params.reportedDuplicates > 0
        ? { ...basePart, reportedDuplicates: params.reportedDuplicates }
        : basePart;

    parts.push(part);
  }

  const [first, ...rest] = parts;

  if (!first) throw new Error("Expected at least one census part.");

  return [first, ...rest];
}

export const runSourceDailyIngestion = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly runner: ChunkRunner;
  readonly maxChunks?: number;
}) {
  const { source, day, runId, runner } = params;
  const maxChunks = params.maxChunks ?? MAX_CHUNKS_PER_RUN;

  const paused = yield* readPausedSourceSet();

  if (paused.has(source))
    return { source, day, runId, status: "paused_source" } satisfies SourceRunOutcome;

  if (yield* isSourcePublishedForDay(source, day))
    return { source, day, runId, status: "already_published" } satisfies SourceRunOutcome;

  const startedAt = yield* Clock.currentTimeMillis;
  yield* recordAttemptStart({ source, day, runId, startedAt });

  const yardsByCode = new Map<string, CensusYard>();
  const vehiclesByVin = new Map<string, CensusVehicle>();
  const observedByKey = new Map<string, { vin: string; locationCode: string }>();

  let raw = 0;
  let processed = 0;
  let rejected = 0;
  let reportedDuplicates = 0;
  let cursor: unknown = undefined;
  let checkpointState: unknown = undefined;
  let completed = false;

  for (let step = 0; step < maxChunks; step += 1) {
    let chunkRequest: ChunkRequest = { source, day, runId };

    if (cursor !== undefined) chunkRequest = { ...chunkRequest, cursor };

    if (checkpointState !== undefined) chunkRequest = { ...chunkRequest, checkpointState };

    const chunkResult = yield* runner.runChunk(chunkRequest).pipe(Effect.result);

    if (Result.isFailure(chunkResult)) {
      const completedAt = yield* Clock.currentTimeMillis;
      const validationRejected = !chunkResult.failure.transient;
      yield* recordAttemptFailed({
        source,
        day,
        completedAt,
        validationRejected,
        error: chunkResult.failure.message,
      });

      return {
        source,
        day,
        runId,
        status: validationRejected ? "rejected" : "failed",
        error: chunkResult.failure.message,
      } satisfies SourceRunOutcome;
    }

    const chunk = chunkResult.success;

    if (chunk.restart) {
      yardsByCode.clear();
      vehiclesByVin.clear();
      observedByKey.clear();
      raw = 0;
      processed = 0;
      rejected = 0;
      reportedDuplicates = 0;
    }

    for (const yard of chunk.yards) yardsByCode.set(yard.code, yard);

    for (const vehicle of chunk.vehicles) {
      if (!vehiclesByVin.has(vehicle.vin)) vehiclesByVin.set(vehicle.vin, vehicle);
    }

    for (const obs of chunk.observedVins) {
      observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);
    }

    raw += chunk.raw;
    processed += chunk.processed;
    rejected += chunk.rejected;
    reportedDuplicates += chunk.duplicateVehicles;
    cursor = chunk.cursor;
    checkpointState = chunk.checkpointState;

    if (chunk.status === "failed") {
      const completedAt = yield* Clock.currentTimeMillis;
      const error = chunk.errors.join("; ") || `Source ${source} chunk failed.`;
      const validationRejected = chunk.failureKind === "deterministic";
      yield* recordAttemptFailed({ source, day, completedAt, validationRejected, error });

      return {
        source,
        day,
        runId,
        status: validationRejected ? "rejected" : "failed",
        error,
      } satisfies SourceRunOutcome;
    }

    if (chunk.status === "complete") {
      if (!chunk.terminal) {
        const completedAt = yield* Clock.currentTimeMillis;
        const error = `Source ${source} returned complete status without terminal proof.`;
        yield* recordAttemptFailed({ source, day, completedAt, validationRejected: true, error });

        return { source, day, runId, status: "rejected", error } satisfies SourceRunOutcome;
      }

      completed = true;
      break;
    }
  }

  if (!completed) {
    const completedAt = yield* Clock.currentTimeMillis;
    const error = `Source ${source} exceeded ${maxChunks} chunks without reaching terminal completion.`;
    yield* recordAttemptFailed({ source, day, completedAt, validationRejected: false, error });

    return { source, day, runId, status: "failed", error } satisfies SourceRunOutcome;
  }

  const yards = [...yardsByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  const vehicles = [...vehiclesByVin.values()].sort((a, b) => a.vin.localeCompare(b.vin));
  const acceptedCodes = new Set(yards.map((y) => y.code));

  // Filter extra observations to accepted yards so stageSourceCensusPart accepts them cleanly.
  const extraObserved = [...observedByKey.values()].filter((o) =>
    acceptedCodes.has(o.locationCode),
  );

  if (yards.length === 0) {
    const completedAt = yield* Clock.currentTimeMillis;
    const error = `Source ${source} completed with zero accepted yards.`;
    yield* recordAttemptFailed({ source, day, completedAt, validationRejected: true, error });

    return { source, day, runId, status: "rejected", error } satisfies SourceRunOutcome;
  }

  const parts = buildCensusParts({
    yards,
    vehicles,
    extraObserved,
    raw: Math.max(raw, processed, vehicles.length),
    processed: Math.max(processed, vehicles.length + rejected),
    rejected,
    reportedDuplicates,
  });

  const partDigests = parts.map(censusPartDigest);
  const [firstDigest, ...restDigests] = partDigests;

  if (!firstDigest) throw new Error("Expected at least one part digest.");

  const closureSha256 = closureDigest({ source, day, runId, parts: partDigests });

  const publishEffect = Effect.gen(function* () {
    yield* ensureSourceBaseline(source, startedAt);
    const knownYards = yield* listKnownSourceYards(source);

    const allCodes = [...new Set([...acceptedCodes, ...knownYards])].sort((a, b) =>
      a.localeCompare(b),
    );

    const yardDispositions = allCodes.map((code) => ({
      code,
      disposition: acceptedCodes.has(code) ? ("accepted" as const) : ("preserved" as const),
    }));

    const [firstYard, ...restYards] = yardDispositions;

    if (!firstYard) throw new Error("Expected at least one yard disposition.");

    const planYards: CensusPlan["yards"] = [firstYard, ...restYards];
    const priorAccepted = yield* scopedSourcePrior(source, planYards);
    const totalProcessed = Math.max(processed, vehicles.length + rejected);
    const totalRaw = Math.max(raw, totalProcessed);

    const baseExpected: CensusPlan["expected"] = {
      raw: totalRaw,
      processed: totalProcessed,
      rejected,
      unique: vehicles.length,
    };

    const expected: CensusPlan["expected"] =
      reportedDuplicates > 0 ? { ...baseExpected, reportedDuplicates } : baseExpected;

    const plan: CensusPlan = {
      source,
      day,
      runId,
      closureSha256,
      startedAt,
      priorAccepted,
      parts: [firstDigest, ...restDigests],
      yards: planYards,
      expected,
    };

    const identity: CensusIdentity = { source, day, runId, closureSha256 };

    yield* openSourceCensus(plan);

    for (const part of parts) yield* stageSourceCensusPart(identity, part);

    return yield* publishSourceCensus(identity);
  });

  const published = yield* publishEffect.pipe(Effect.result);

  if (Result.isFailure(published)) {
    const completedAt = yield* Clock.currentTimeMillis;
    const error = String(published.failure);
    yield* recordAttemptFailed({ source, day, completedAt, validationRejected: true, error });

    return { source, day, runId, status: "rejected", error } satisfies SourceRunOutcome;
  }

  const completedAt = yield* Clock.currentTimeMillis;
  yield* recordAttemptPublished({ source, day, completedAt });

  return {
    source,
    day,
    runId,
    status: "published",
    accepted: published.success.accepted,
    observed: published.success.observed,
    yards: published.success.yards,
  } satisfies SourceRunOutcome;
});
