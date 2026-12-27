import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  EngineProgress,
  type EnginePartStore,
  type PartStoreError,
  type RunKeyScope,
  type SliceObservation,
  type StagedVehicleEntry,
  type VehiclePartRef,
  type YardProgressStats,
} from "./progress.ts";
import type {
  CensusVehicle,
  JsonValue,
  KeptVehicleRef,
  KeptYardReason,
  PaginationStructure,
  YardDefinition,
  YardOutcome,
} from "./public.ts";
import {
  assembleSecondReadPublished,
  reconcileRosterDiscrepancies,
  reconcileUnreadableSlices,
} from "./runner-reconcile.ts";
import { validCanonicalVin, type ChunkStepState } from "./runner-step.ts";
import { SecondRead } from "./second-read.ts";

export interface PriorRunSnapshot {
  readonly priorCountsByYard: ReadonlyMap<string, number>;
  readonly priorVehiclesByYardSlice?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
  readonly priorVehiclesByYard?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
}

export interface FinalizeYardsSummary {
  readonly outcomes: readonly YardOutcome[];
  readonly finalVehicleParts: readonly VehiclePartRef[];
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly confirmedFromPriorRoster: number;
  readonly conflictCount: number;
}

interface CandidateAcceptedYard {
  readonly yard: YardDefinition;
  readonly priorCount: number;
  readonly publishedEntries: readonly StagedVehicleEntry[];
  readonly accepted: YardOutcome;
}

function groupByYard(entries: readonly StagedVehicleEntry[]): Map<string, StagedVehicleEntry[]> {
  const byYard = new Map<string, StagedVehicleEntry[]>();

  for (const entry of entries) {
    const list = byYard.get(entry.vehicle.locationCode);

    if (list === undefined) byYard.set(entry.vehicle.locationCode, [entry]);
    else list.push(entry);
  }

  return byYard;
}

function findCrossYardValidVinConflicts(
  candidates: readonly CandidateAcceptedYard[],
): ReadonlySet<string> {
  const vinToYard = new Map<string, string>();
  const conflicted = new Set<string>();

  for (const candidate of candidates) {
    for (const entry of candidate.publishedEntries) {
      const validVin = validCanonicalVin(entry.vehicle.vin, entry.vehicle.year);

      if (validVin === null) continue;

      const existingYard = vinToYard.get(validVin);

      if (existingYard === undefined) {
        vinToYard.set(validVin, candidate.yard.code);
      } else if (existingYard !== candidate.yard.code) {
        conflicted.add(existingYard);
        conflicted.add(candidate.yard.code);
      }
    }
  }

  return conflicted;
}

function checkYardTotals(
  yardCode: string,
  publishedCount: number,
  keptCount: number,
  waitingForVinCount: number,
  stats: YardProgressStats | undefined,
  sliceObservations: readonly SliceObservation[],
): string | null {
  if (stats?.claimedTotalError !== null && stats?.claimedTotalError !== undefined) {
    return `${yardCode}: ${stats.claimedTotalError}`;
  }

  for (const obs of sliceObservations) {
    if (obs.yardCode !== yardCode || obs.claimedTotal === null) continue;

    const sliceErr = SecondRead.claimedTotalDisagreement(obs.rawRows, obs.claimedTotal);

    if (sliceErr !== null) return `${yardCode} slice "${obs.sliceKey}": ${sliceErr}`;
  }

  const totalAccounted =
    publishedCount +
    keptCount +
    waitingForVinCount +
    (stats?.rejectedCount ?? 0) +
    (stats?.duplicateCount ?? 0);

  const yardErr = SecondRead.claimedTotalDisagreement(totalAccounted, stats?.claimedTotal ?? null);

  return yardErr === null ? null : `${yardCode}: ${yardErr}`;
}

export function finalizeRunYards<TState extends JsonValue | undefined>(input: {
  readonly pagination: PaginationStructure;
  readonly yards: readonly YardDefinition[];
  readonly openingEntries: readonly StagedVehicleEntry[];
  readonly closingEntries: readonly StagedVehicleEntry[];
  readonly stepState: ChunkStepState<TState>;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly partStore: EnginePartStore;
  readonly scope: RunKeyScope;
}): Effect.Effect<FinalizeYardsSummary, PartStoreError> {
  return Effect.gen(function* () {
    const { stepState } = input;
    const openingByYard = groupByYard(input.openingEntries);
    const closingByYard = groupByYard(input.closingEntries);
    const priorSliceIndex = new Map<string, readonly CensusVehicle[]>();

    for (const [key, vehicles] of input.priorState?.priorVehiclesByYardSlice ?? []) {
      priorSliceIndex.set(key.toLowerCase(), vehicles);
    }

    const outcomesByCode = new Map<string, YardOutcome>();
    const candidates: CandidateAcceptedYard[] = [];
    let totalWaitingForVinCount = 0;
    let totalEnrichmentOnlyDroppedCount = 0;
    let totalConfirmedFromPriorRoster = 0;
    let totalConflictCount = 0;

    const hold = (
      code: string,
      reason: KeptYardReason,
      detail: string,
      priorCount: number,
      observedCount: number | null,
    ) => {
      outcomesByCode.set(
        code,
        VerifiedYardOutcomes.kept({ code, reason, detail, priorCount, observedCount }),
      );
    };

    for (const yard of input.yards) {
      const priorCount = input.priorState?.priorCountsByYard.get(yard.code) ?? 0;
      const guardFailure = stepState.guardFailures.find((e) => e.yardCode === yard.code);

      if (guardFailure !== undefined) {
        hold(yard.code, "owner-or-config-changed", guardFailure.detail, priorCount, null);
        continue;
      }

      const blocked = stepState.transportBlockedYards.find((e) => e.yardCode === yard.code);

      if (blocked !== undefined) {
        hold(yard.code, blocked.reason, blocked.detail, priorCount, null);
        continue;
      }

      const stats = stepState.yardStats.find((e) => e.yardCode === yard.code);

      if ((stats?.pagesCompleted ?? 0) === 0) {
        hold(
          yard.code,
          "no-pages-visited",
          `No page completed for ${yard.code}.`,
          priorCount,
          null,
        );
        continue;
      }

      const yardCandidates = stepState.closingCandidates.filter((c) => c.yardCode === yard.code);

      const secondRead = assembleSecondReadPublished({
        yardCode: yard.code,
        pagination: input.pagination,
        openingEntries: openingByYard.get(yard.code) ?? [],
        closingEntries: closingByYard.get(yard.code) ?? [],
        yardCandidates,
        closingFailedPageKeys: stepState.closingFailedPageKeys,
        confirmedEmptyClosing: stats?.confirmedEmptyClosing === true,
        listingPageCount: stats?.listingPages ?? yardCandidates.length,
        observedRowCount: stats?.observedRows ?? 0,
        claimedTotal: stats?.claimedTotal ?? null,
        truncated: stats?.truncated ?? false,
      });

      if (secondRead.verdict === null) {
        hold(
          yard.code,
          secondRead.holdReason ?? "second-read-drift",
          secondRead.holdDetail ?? `Second-read failed for ${yard.code}.`,
          priorCount,
          (openingByYard.get(yard.code) ?? []).length,
        );
        continue;
      }

      const publishedEntries = [...secondRead.publishedEntries];
      const publishedVinSet = new Set(publishedEntries.map((e) => e.vehicle.vin.toUpperCase()));
      const keptVehicles: KeptVehicleRef[] = [];
      const keptVinSet = new Set<string>();
      const priorYardVehicles = input.priorState?.priorVehiclesByYard?.get(yard.code) ?? [];

      const yardDiscrepancies = stepState.enrichmentDiscrepancies.filter(
        (d) => d.yardCode === yard.code,
      );

      const roster = reconcileRosterDiscrepancies({
        yardCode: yard.code,
        discrepancies: yardDiscrepancies,
        priorYardVehicles,
        publishedEntries,
        publishedVinSet,
        keptVehicles,
        keptVinSet,
      });

      totalWaitingForVinCount += roster.waitingForVinCount;
      totalEnrichmentOnlyDroppedCount += roster.enrichmentOnlyDroppedCount;
      totalConfirmedFromPriorRoster += roster.confirmedFromPriorRoster;
      totalConflictCount += roster.conflictCount;

      const slices = reconcileUnreadableSlices({
        yardCode: yard.code,
        slices: stepState.unreadableSlices.filter((s) => s.yardCode === yard.code),
        priorCount,
        priorSliceIndex,
        priorYardVehicles,
        publishedVinSet,
        keptVehicles,
        keptVinSet,
      });

      if (slices.holdDetail !== null) {
        hold(
          yard.code,
          "unreadable-slice-unmatched-prior",
          slices.holdDetail,
          priorCount,
          publishedEntries.length,
        );
        continue;
      }

      const unsettledCount =
        slices.sliceUnsettledCount +
        roster.conflictCount +
        roster.waitingForVinCount +
        secondRead.closingFailedCarCount;

      const denom = Math.max(
        priorCount,
        publishedEntries.length + keptVehicles.length + roster.waitingForVinCount,
      );

      const unsettledShareRatio = denom > 0 ? unsettledCount / denom : unsettledCount > 0 ? 1 : 0;

      if (unsettledCount > 0 && unsettledShareRatio > ENGINE_LIMITS.unreadableSliceMaxRatio) {
        hold(
          yard.code,
          yardDiscrepancies.length > 0
            ? "unsettled-share-cap-exceeded"
            : "unreadable-slice-cap-exceeded",
          `Unsettled share for ${yard.code} is ${(unsettledShareRatio * 100).toFixed(1)}%, exceeding 30% cap.`,
          priorCount,
          publishedEntries.length,
        );
        continue;
      }

      if (
        publishedEntries.length === 0 &&
        keptVehicles.length === 0 &&
        stats?.confirmedEmpty !== true
      ) {
        hold(
          yard.code,
          "unreadable-opening",
          `Yard ${yard.code} produced 0 cars without confirmed-empty signal.`,
          priorCount,
          0,
        );
        continue;
      }

      const totalsErr = checkYardTotals(
        yard.code,
        publishedEntries.length,
        keptVehicles.length,
        roster.waitingForVinCount,
        stats,
        stepState.sliceObservations,
      );

      if (totalsErr !== null) {
        hold(yard.code, "claimed-total-mismatch", totalsErr, priorCount, publishedEntries.length);
        continue;
      }

      const totalCoverage = publishedEntries.length + keptVehicles.length;

      if (totalCoverage < yard.initialMinimumCount) {
        hold(
          yard.code,
          "below-minimum-floor",
          `Yard ${yard.code} coverage ${totalCoverage} is below floor ${yard.initialMinimumCount}.`,
          priorCount,
          publishedEntries.length,
        );
        continue;
      }

      candidates.push({
        yard,
        priorCount,
        publishedEntries,
        accepted: VerifiedYardOutcomes.accepted({
          yard,
          observedCount: publishedEntries.length,
          keptVehicles,
          preservedSlices: slices.preservedSlices,
          confirmedFromPriorRoster: roster.confirmedFromPriorRoster,
          waitingForVinCount: roster.waitingForVinCount,
          enrichmentOnlyDroppedCount: roster.enrichmentOnlyDroppedCount,
          unsettledShareRatio,
          secondRead: secondRead.verdict,
        }),
      });
    }

    const conflictedYards = findCrossYardValidVinConflicts(candidates);
    const acceptedEntriesToPublish: StagedVehicleEntry[] = [];

    for (const c of candidates) {
      if (conflictedYards.has(c.yard.code)) {
        hold(
          c.yard.code,
          "cross-yard-vin-conflict",
          `Yard ${c.yard.code} shares a valid VIN with another yard.`,
          c.priorCount,
          c.publishedEntries.length,
        );
        continue;
      }

      for (const entry of c.publishedEntries) acceptedEntriesToPublish.push(entry);
      outcomesByCode.set(c.yard.code, c.accepted);
    }

    const outcomes: YardOutcome[] = [];

    for (const yard of input.yards) {
      const resolved = outcomesByCode.get(yard.code);

      if (resolved !== undefined) outcomes.push(resolved);
    }

    const finalVehicleParts: VehiclePartRef[] = [];

    for (
      let offset = 0;
      offset < acceptedEntriesToPublish.length;
      offset += ENGINE_LIMITS.maxVehiclesPerPart
    ) {
      finalVehicleParts.push(
        yield* EngineProgress.writeVehiclePart(
          input.partStore,
          input.scope,
          stepState.vehicleParts.length + finalVehicleParts.length,
          acceptedEntriesToPublish.slice(offset, offset + ENGINE_LIMITS.maxVehiclesPerPart),
          "opening",
        ),
      );
    }

    return {
      outcomes,
      finalVehicleParts,
      waitingForVinCount: totalWaitingForVinCount,
      enrichmentOnlyDroppedCount: totalEnrichmentOnlyDroppedCount,
      confirmedFromPriorRoster: totalConfirmedFromPriorRoster,
      conflictCount: totalConflictCount,
    };
  });
}
