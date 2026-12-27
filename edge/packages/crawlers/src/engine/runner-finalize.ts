import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  EngineProgress,
  type EnginePartStore,
  type PartStoreError,
  type RunKeyScope,
  type StagedVehicleEntry,
  type TransportBlockedYard,
  type VehiclePartRef,
  type YardProgressStats,
} from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  SecondReadPassedVerdict,
  type CensusVehicle,
  type KeptVehicleRef,
  type KeptYardReason,
  type PageRequest,
  type PaginationStructure,
  type PreservedSliceSummary,
  type RosterEnrichmentDiscrepancy,
  type UnreadableSlice,
  type YardDefinition,
  type YardGuardFailure,
  type YardOutcome,
} from "./public.ts";
import { selectBookendPages } from "./runner-closing.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";

export interface PriorRunSnapshot {
  readonly priorCountsByYard: ReadonlyMap<string, number>;
  /** Keyed by `${yardCode}::${sliceKey}` (matched case-insensitively) for unreadable-slice kept VINs. */
  readonly priorVehiclesByYardSlice?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
  /** Prior vehicles per yard for authoritative-roster stock+YMM matching & two-list conflict keeping. */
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

function groupEntriesByYard(
  entries: readonly StagedVehicleEntry[],
): Map<string, StagedVehicleEntry[]> {
  const byYard = new Map<string, StagedVehicleEntry[]>();

  for (const entry of entries) {
    const code = entry.vehicle.locationCode;
    const list = byYard.get(code);

    if (list === undefined) {
      byYard.set(code, [entry]);
    } else {
      list.push(entry);
    }
  }

  return byYard;
}

function findCrossYardVinConflicts(entries: readonly StagedVehicleEntry[]): ReadonlySet<string> {
  const vinToYard = new Map<string, string>();
  const conflictedYards = new Set<string>();

  for (const entry of entries) {
    const vin = entry.vehicle.vin.toUpperCase();
    const existingYard = vinToYard.get(vin);

    if (existingYard === undefined) {
      vinToYard.set(vin, entry.vehicle.locationCode);
    } else if (existingYard !== entry.vehicle.locationCode) {
      conflictedYards.add(existingYard);
      conflictedYards.add(entry.vehicle.locationCode);
    }
  }

  return conflictedYards;
}

function buildCaseInsensitiveSliceIndex(
  priorBySlice?: ReadonlyMap<string, readonly CensusVehicle[]>,
): ReadonlyMap<string, readonly CensusVehicle[]> {
  const normalized = new Map<string, readonly CensusVehicle[]>();

  if (priorBySlice === undefined) return normalized;

  for (const [key, vehicles] of priorBySlice) {
    normalized.set(key.toLowerCase(), vehicles);
  }

  return normalized;
}

export function finalizeRunYards(input: {
  readonly pagination: PaginationStructure;
  readonly yards: readonly YardDefinition[];
  readonly openingEntries: readonly StagedVehicleEntry[];
  readonly closingEntries: readonly StagedVehicleEntry[];
  readonly closingCandidates: readonly PageRequest[];
  readonly yardStats: readonly YardProgressStats[];
  readonly unreadableSlices: readonly UnreadableSlice[];
  readonly enrichmentDiscrepancies: readonly RosterEnrichmentDiscrepancy[];
  readonly guardFailures: readonly YardGuardFailure[];
  readonly transportBlockedYards: readonly TransportBlockedYard[];
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly partStore: EnginePartStore;
  readonly scope: RunKeyScope;
  readonly partOrdinalBase: number;
}): Effect.Effect<FinalizeYardsSummary, PartStoreError> {
  return Effect.gen(function* () {
    const openingByYard = groupEntriesByYard(input.openingEntries);
    const closingByYard = groupEntriesByYard(input.closingEntries);
    const crossYardConflictedYards = findCrossYardVinConflicts(input.openingEntries);

    const priorSliceIndex = buildCaseInsensitiveSliceIndex(
      input.priorState?.priorVehiclesByYardSlice,
    );

    const outcomes: YardOutcome[] = [];
    const acceptedEntriesToPublish: StagedVehicleEntry[] = [];
    let totalWaitingForVinCount = 0;
    let totalEnrichmentOnlyDroppedCount = 0;
    let totalConfirmedFromPriorRoster = 0;
    let totalConflictCount = 0;

    for (const yard of input.yards) {
      const priorCount = input.priorState?.priorCountsByYard.get(yard.code) ?? 0;

      const guardFailure = input.guardFailures.find((entry) => entry.yardCode === yard.code);

      if (guardFailure !== undefined) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "owner-or-config-changed",
            detail: guardFailure.detail,
            priorCount,
            observedCount: null,
          }),
        );
        continue;
      }

      const blocked = input.transportBlockedYards.find((entry) => entry.yardCode === yard.code);

      if (blocked !== undefined) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: blocked.reason,
            detail: blocked.detail,
            priorCount,
            observedCount: null,
          }),
        );
        continue;
      }

      if (crossYardConflictedYards.has(yard.code)) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "cross-yard-vin-conflict",
            detail: `Yard ${yard.code} shares a duplicate VIN with another yard in the same run; neither conflicting yard publishes.`,
            priorCount,
            observedCount: (openingByYard.get(yard.code) ?? []).length,
          }),
        );
        continue;
      }

      let yardEntries = [...(openingByYard.get(yard.code) ?? [])];
      const stats = input.yardStats.find((entry) => entry.yardCode === yard.code);

      const yardCandidates = input.closingCandidates.filter(
        (candidate) => candidate.yardCode === yard.code,
      );

      // 1. Unreadable slices (#1, #8) + asymmetric authoritative-roster vs enrichment-list join
      const yardUnreadableSlices = input.unreadableSlices.filter(
        (slice) => slice.yardCode === yard.code,
      );

      const yardDiscrepancies = input.enrichmentDiscrepancies.filter(
        (item) => item.yardCode === yard.code,
      );

      const keptVehicles: KeptVehicleRef[] = [];
      const keptVinSet = new Set<string>();
      const preservedSlices: PreservedSliceSummary[] = [];
      const seenObservedVins = new Set(yardEntries.map((entry) => entry.vehicle.vin.toUpperCase()));
      let sliceUnsettledCount = 0;
      let unmatchedAdvertisedSlice: UnreadableSlice | null = null;

      for (const slice of yardUnreadableSlices) {
        const priorSliceVehicles =
          priorSliceIndex.get(`${yard.code.toLowerCase()}::${slice.sliceKey.toLowerCase()}`) ?? [];

        let matchedPriorCount = 0;

        for (const priorVehicle of priorSliceVehicles) {
          const vinUpper = priorVehicle.vin.toUpperCase();

          if (seenObservedVins.has(vinUpper) || keptVinSet.has(vinUpper)) continue;
          keptVinSet.add(vinUpper);
          keptVehicles.push({
            vin: priorVehicle.vin,
            reason: `unreadable-slice:${slice.sliceKey}:${slice.reason}`,
            source: "unreadable-slice",
          });
          matchedPriorCount += 1;
        }

        const advertised = slice.advertisedCount ?? 0;

        if (matchedPriorCount === 0 && advertised > 0) {
          unmatchedAdvertisedSlice = slice;
        }

        const sliceUnsettled = Math.max(matchedPriorCount, advertised);
        sliceUnsettledCount += sliceUnsettled;

        preservedSlices.push({
          sliceKey: slice.sliceKey,
          reason: slice.reason,
          keptVehicleCount: matchedPriorCount,
          advertisedCount: slice.advertisedCount ?? null,
          unsettledRatioOfPrior: priorCount > 0 ? sliceUnsettled / priorCount : 1,
        });
      }

      if (unmatchedAdvertisedSlice !== null) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "unreadable-slice-unmatched-prior",
            detail: `Unreadable slice "${unmatchedAdvertisedSlice.sliceKey}" for ${yard.code} advertised ${String(unmatchedAdvertisedSlice.advertisedCount)} cars but matched 0 prior vehicles.`,
            priorCount,
            observedCount: yardEntries.length,
          }),
        );
        continue;
      }

      let confirmedFromPriorRoster = 0;
      let waitingForVinCount = 0;
      let enrichmentOnlyDroppedCount = 0;
      let conflictCount = 0;

      if (yardDiscrepancies.length > 0) {
        const priorYardVehicles = input.priorState?.priorVehiclesByYard?.get(yard.code) ?? [];
        const priorByVin = new Map<string, CensusVehicle>();
        const priorByStock = new Map<string, CensusVehicle>();

        for (const priorVehicle of priorYardVehicles) {
          priorByVin.set(priorVehicle.vin.toUpperCase(), priorVehicle);

          if (priorVehicle.stockNumber !== null) {
            priorByStock.set(priorVehicle.stockNumber.toUpperCase(), priorVehicle);
          }
        }

        const handledStocks = new Set<string>();

        for (const item of yardDiscrepancies) {
          const stockKey = item.stockNumber.trim().toUpperCase();

          if (handledStocks.has(stockKey)) continue;
          handledStocks.add(stockKey);

          if (item.kind === "enrichment-only") {
            enrichmentOnlyDroppedCount += 1;
            continue;
          }

          const priorByStockMatch = priorByStock.get(stockKey);

          if (item.kind === "roster-only") {
            if (priorByStockMatch !== undefined) {
              if (AuthoritativeRosterJoin.ymmAgrees(item, priorByStockMatch)) {
                // Rule 1: On yard's authoritative list + stock & YMM match prior -> seen today!
                const vinUpper = priorByStockMatch.vin.toUpperCase();

                if (!seenObservedVins.has(vinUpper)) {
                  seenObservedVins.add(vinUpper);
                  yardEntries.push({
                    identityKey: item.stockNumber,
                    pageKey: `roster-confirmed::${yard.code}`,
                    vehicle: priorByStockMatch,
                  });
                  confirmedFromPriorRoster += 1;
                }
              } else {
                // Rule 4: Stock reused with conflicting YMM -> keptVehicles (publisher keeps prior row untouched)
                conflictCount += 1;
                const vinUpper = priorByStockMatch.vin.toUpperCase();

                if (!seenObservedVins.has(vinUpper) && !keptVinSet.has(vinUpper)) {
                  keptVinSet.add(vinUpper);
                  keptVehicles.push({
                    vin: priorByStockMatch.vin,
                    reason: `two-list-conflict:${item.stockNumber}:YMM mismatch`,
                    source: "two-list-conflict",
                  });
                }
              }
            } else {
              // Rule 2: New on yard's list without VIN yet -> left out, reported in waitingForVinCount
              waitingForVinCount += 1;
            }

            continue;
          }

          // Rule 4: Explicit conflict -> emit prior VIN in keptVehicles (never stamped today)
          conflictCount += 1;

          const priorMatch =
            priorByStockMatch ??
            (item.vin !== null ? priorByVin.get(item.vin.toUpperCase()) : undefined);

          if (priorMatch !== undefined) {
            const vinUpper = priorMatch.vin.toUpperCase();

            if (!seenObservedVins.has(vinUpper) && !keptVinSet.has(vinUpper)) {
              keptVinSet.add(vinUpper);
              keptVehicles.push({
                vin: priorMatch.vin,
                reason: `two-list-conflict:${item.stockNumber}:${item.detail}`,
                source: "two-list-conflict",
              });
            }
          }
        }
      }

      totalWaitingForVinCount += waitingForVinCount;
      totalEnrichmentOnlyDroppedCount += enrichmentOnlyDroppedCount;
      totalConfirmedFromPriorRoster += confirmedFromPriorRoster;
      totalConflictCount += conflictCount;

      const unsettledCount = sliceUnsettledCount + conflictCount + waitingForVinCount;
      const shareDenominator = Math.max(priorCount, yardEntries.length + unsettledCount);

      const unsettledShareRatio =
        shareDenominator > 0
          ? unsettledCount / shareDenominator
          : yardUnreadableSlices.length > 0
            ? 1
            : 0;

      if (
        (yardUnreadableSlices.length > 0 || yardDiscrepancies.length > 0) &&
        unsettledShareRatio > ENGINE_LIMITS.unreadableSliceMaxRatio
      ) {
        const capReason: KeptYardReason =
          yardDiscrepancies.length > 0
            ? "unsettled-share-cap-exceeded"
            : "unreadable-slice-cap-exceeded";

        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: capReason,
            detail: `Unsettled share for ${yard.code} is ${(unsettledShareRatio * 100).toFixed(1)}% (${sliceUnsettledCount} unreadable-slice + ${conflictCount} conflicts + ${waitingForVinCount} waiting-for-VIN of ${shareDenominator}), exceeding 30% cap.`,
            priorCount,
            observedCount: yardEntries.length,
          }),
        );
        continue;
      }

      // 2. Claimed total mismatch check across ALL three pagination modes (#3)
      const claimedMismatch = SecondRead.claimedTotalDisagreement(
        yardEntries.length + keptVehicles.length + waitingForVinCount,
        stats?.claimedTotal ?? null,
      );

      if (claimedMismatch !== null) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "claimed-total-mismatch",
            detail: `${yard.code}: ${claimedMismatch}`,
            priorCount,
            observedCount: yardEntries.length,
          }),
        );
        continue;
      }

      // 3. Derived second-read comparison (#4 exact bookend pages, #17 publish closing list!)
      const derivedMode = SecondRead.deriveMode(input.pagination, {
        listingPageCount: stats?.listingPages ?? yardCandidates.length,
        observedCount: stats?.observedRows ?? yardEntries.length,
        claimedTotal: stats?.claimedTotal ?? null,
        truncated: stats?.truncated ?? false,
      });

      const yardClosing = closingByYard.get(yard.code) ?? [];

      const secondReadOutcome: {
        readonly verdict: SecondReadPassedVerdict | null;
        readonly driftDetail: string | null;
        readonly publishedEntries: readonly StagedVehicleEntry[];
      } = SecondReadMode.$match(derivedMode, {
        None: ({ reason }) => ({
          verdict: SecondReadPassedVerdict.NotApplicable({ reason }),
          driftDetail: null,
          publishedEntries: yardEntries,
        }),
        FullYard: () => {
          const comparison = SecondRead.compare(
            yardEntries.map((entry) => toComparableVehicleView(entry.vehicle, entry.identityKey)),
            yardClosing.map((entry) => toComparableVehicleView(entry.vehicle, entry.identityKey)),
          );

          return SecondReadComparisonResult.$match(comparison, {
            Passed: ({ removed, added, changed, tolerance }) => ({
              verdict: SecondReadPassedVerdict.Passed({ removed, added, changed, tolerance }),
              driftDetail: null,
              // Publish the CLOSING list (new cars included, removed left out, changed updated)!
              publishedEntries: yardClosing,
            }),
            Drifted: ({ detail }) => ({
              verdict: null,
              driftDetail: detail,
              publishedEntries: yardEntries,
            }),
          });
        },
        Bookends: () => {
          const bookendKeys = new Set(selectBookendPages(yardCandidates).map((page) => page.key));
          const bookendOpening = yardEntries.filter((entry) => bookendKeys.has(entry.pageKey));
          const bookendClosing = yardClosing.filter((entry) => bookendKeys.has(entry.pageKey));

          // Compare EXACTLY the opening cars from bookend pages vs closing cars from those same pages!
          const comparison = SecondRead.compare(
            bookendOpening.map((entry) =>
              toComparableVehicleView(entry.vehicle, entry.identityKey),
            ),
            bookendClosing.map((entry) =>
              toComparableVehicleView(entry.vehicle, entry.identityKey),
            ),
          );

          return SecondReadComparisonResult.$match(comparison, {
            Passed: ({ removed, added, changed, tolerance }) => ({
              verdict: SecondReadPassedVerdict.Passed({ removed, added, changed, tolerance }),
              driftDetail: null,
              publishedEntries: SecondRead.publishBookendClosing(
                yardEntries,
                bookendClosing,
                bookendKeys,
              ),
            }),
            Drifted: ({ detail }) => ({
              verdict: null,
              driftDetail: detail,
              publishedEntries: yardEntries,
            }),
          });
        },
      });

      if (secondReadOutcome.verdict === null) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "second-read-drift",
            detail: secondReadOutcome.driftDetail ?? `Second-read drift for ${yard.code}.`,
            priorCount,
            observedCount: yardEntries.length,
          }),
        );
        continue;
      }

      const publishedEntries = secondReadOutcome.publishedEntries;
      const totalCoverage = publishedEntries.length + keptVehicles.length;

      // 4. Parity floor (`initialMinimumCount`); drop guard & quality ratios stay in driver/publisher!
      if (totalCoverage < yard.initialMinimumCount) {
        outcomes.push(
          VerifiedYardOutcomes.kept({
            code: yard.code,
            reason: "below-minimum-floor",
            detail: `Yard ${yard.code} coverage ${totalCoverage} (${publishedEntries.length} observed + ${keptVehicles.length} kept) is below parity floor ${yard.initialMinimumCount}.`,
            priorCount,
            observedCount: publishedEntries.length,
          }),
        );
        continue;
      }

      for (const entry of publishedEntries) {
        acceptedEntriesToPublish.push(entry);
      }

      outcomes.push(
        VerifiedYardOutcomes.accepted({
          yard,
          observedCount: publishedEntries.length,
          keptVehicles,
          preservedSlices,
          confirmedFromPriorRoster,
          waitingForVinCount,
          enrichmentOnlyDroppedCount,
          unsettledShareRatio,
          secondRead: secondReadOutcome.verdict,
        }),
      );
    }

    // Build final published vehicleParts EXCLUSIVELY from AcceptedYard observed entries (#6, #8).
    const finalVehicleParts: VehiclePartRef[] = [];

    for (
      let offset = 0;
      offset < acceptedEntriesToPublish.length;
      offset += ENGINE_LIMITS.maxVehiclesPerPart
    ) {
      const batch = acceptedEntriesToPublish.slice(
        offset,
        offset + ENGINE_LIMITS.maxVehiclesPerPart,
      );

      const ref = yield* EngineProgress.writeVehiclePart(
        input.partStore,
        input.scope,
        input.partOrdinalBase + finalVehicleParts.length,
        batch,
        "opening",
      );

      finalVehicleParts.push(ref);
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
