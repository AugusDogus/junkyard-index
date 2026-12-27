import type { StagedVehicleEntry } from "./progress.ts";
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
} from "./public.ts";
import { selectBookendPages } from "./runner-closing.ts";
import { validCanonicalVin } from "./runner-step.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";

export interface SecondReadAssemblyResult {
  readonly verdict: SecondReadPassedVerdict | null;
  readonly holdReason: KeptYardReason | null;
  readonly holdDetail: string | null;
  readonly publishedEntries: readonly StagedVehicleEntry[];
  readonly closingFailedCarCount: number;
}

function dedupeEntriesByVin(entries: readonly StagedVehicleEntry[]): StagedVehicleEntry[] {
  const seen = new Set<string>();
  const out: StagedVehicleEntry[] = [];

  for (const entry of entries) {
    const vinUpper = entry.vehicle.vin.toUpperCase();

    if (seen.has(vinUpper)) continue;
    seen.add(vinUpper);
    out.push(entry);
  }

  return out;
}

function compareCheckedPages(input: {
  readonly yardCode: string;
  readonly openingEntries: readonly StagedVehicleEntry[];
  readonly closingEntries: readonly StagedVehicleEntry[];
  readonly targetKeys: ReadonlySet<string>;
  readonly closingFailedPageKeys: ReadonlySet<string>;
  readonly confirmedEmptyClosing: boolean;
  readonly buildPublished: (
    succeededKeys: ReadonlySet<string>,
    comparableClosing: readonly StagedVehicleEntry[],
  ) => readonly StagedVehicleEntry[];
}): SecondReadAssemblyResult {
  const succeededKeys = new Set(
    [...input.targetKeys].filter((key) => !input.closingFailedPageKeys.has(key)),
  );

  if (input.targetKeys.size > 0 && succeededKeys.size === 0) {
    return {
      verdict: null,
      holdReason: "transport-blocked",
      holdDetail: `All closing pages failed for ${input.yardCode}.`,
      publishedEntries: input.openingEntries,
      closingFailedCarCount: input.openingEntries.length,
    };
  }

  const comparableOpening = input.openingEntries.filter((e) => succeededKeys.has(e.pageKey));
  const comparableClosing = input.closingEntries.filter((e) => succeededKeys.has(e.pageKey));

  if (
    comparableClosing.length === 0 &&
    comparableOpening.length > 0 &&
    !input.confirmedEmptyClosing
  ) {
    return {
      verdict: null,
      holdReason: "empty-closing-unconfirmed",
      holdDetail: `Closing read returned 0 cars for ${input.yardCode} without confirmed-empty signal.`,
      publishedEntries: input.openingEntries,
      closingFailedCarCount: 0,
    };
  }

  const comparison = SecondRead.compare(
    comparableOpening.map((e) => toComparableVehicleView(e.vehicle, e.identityKey)),
    comparableClosing.map((e) => toComparableVehicleView(e.vehicle, e.identityKey)),
  );

  const closingFailedCarCount = input.openingEntries.filter(
    (e) => input.targetKeys.has(e.pageKey) && input.closingFailedPageKeys.has(e.pageKey),
  ).length;

  return SecondReadComparisonResult.$match(comparison, {
    Passed: ({ removed, added, changed, tolerance }): SecondReadAssemblyResult => ({
      verdict: SecondReadPassedVerdict.Passed({ removed, added, changed, tolerance }),
      holdReason: null,
      holdDetail: null,
      publishedEntries: input.buildPublished(succeededKeys, comparableClosing),
      closingFailedCarCount,
    }),
    Drifted: ({ detail }): SecondReadAssemblyResult => ({
      verdict: null,
      holdReason: "second-read-drift",
      holdDetail: detail,
      publishedEntries: input.openingEntries,
      closingFailedCarCount,
    }),
  });
}

/**
 * Rule A: the second read ONLY judges whether the yard held still.
 * `Published = closing list + opening cars whose page failed on closing`.
 */
export function assembleSecondReadPublished(input: {
  readonly yardCode: string;
  readonly pagination: PaginationStructure;
  readonly openingEntries: readonly StagedVehicleEntry[];
  readonly closingEntries: readonly StagedVehicleEntry[];
  readonly yardCandidates: readonly PageRequest[];
  readonly closingFailedPageKeys: ReadonlySet<string>;
  readonly confirmedEmptyClosing: boolean;
  readonly listingPageCount: number;
  readonly observedRowCount: number;
  readonly claimedTotal: number | null;
  readonly truncated: boolean;
}): SecondReadAssemblyResult {
  const derivedMode = SecondRead.deriveMode(input.pagination, {
    listingPageCount: input.listingPageCount,
    observedCount: input.observedRowCount,
    claimedTotal: input.claimedTotal,
    truncated: input.truncated,
  });

  return SecondReadMode.$match(derivedMode, {
    None: ({ reason }) => ({
      verdict: SecondReadPassedVerdict.NotApplicable({ reason }),
      holdReason: null,
      holdDetail: null,
      publishedEntries: dedupeEntriesByVin(input.openingEntries),
      closingFailedCarCount: 0,
    }),

    FullYard: () => {
      const candidateKeys = new Set(input.yardCandidates.map((p) => p.key));

      return compareCheckedPages({
        ...input,
        targetKeys: candidateKeys,
        buildPublished: (_succeededKeys, comparableClosing) =>
          dedupeEntriesByVin([
            ...comparableClosing,
            ...input.openingEntries.filter((e) => input.closingFailedPageKeys.has(e.pageKey)),
            ...input.openingEntries.filter((e) => !candidateKeys.has(e.pageKey)),
          ]),
      });
    },

    Bookends: () =>
      compareCheckedPages({
        ...input,
        targetKeys: new Set(selectBookendPages(input.yardCandidates).map((p) => p.key)),
        buildPublished: (succeededKeys, bookendClosing) =>
          SecondRead.publishBookendClosing(input.openingEntries, bookendClosing, succeededKeys),
      }),
  });
}

export interface RosterReconcileResult {
  readonly confirmedFromPriorRoster: number;
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly conflictCount: number;
}

export function reconcileRosterDiscrepancies(input: {
  readonly yardCode: string;
  readonly discrepancies: readonly RosterEnrichmentDiscrepancy[];
  readonly priorYardVehicles: readonly CensusVehicle[];
  readonly publishedEntries: StagedVehicleEntry[];
  readonly publishedVinSet: Set<string>;
  readonly keptVehicles: KeptVehicleRef[];
  readonly keptVinSet: Set<string>;
}): RosterReconcileResult {
  let confirmedFromPriorRoster = 0;
  let waitingForVinCount = 0;
  let enrichmentOnlyDroppedCount = 0;
  let conflictCount = 0;

  if (input.discrepancies.length === 0) {
    return {
      confirmedFromPriorRoster,
      waitingForVinCount,
      enrichmentOnlyDroppedCount,
      conflictCount,
    };
  }

  const priorByVin = new Map<string, CensusVehicle>();
  const priorByStock = new Map<string, CensusVehicle>();

  for (const v of input.priorYardVehicles) {
    priorByVin.set(v.vin.toUpperCase(), v);
    const stock = v.stockNumber?.trim().toUpperCase() ?? "";

    if (stock.length > 0) priorByStock.set(stock, v);
  }

  const keepConflict = (prior: CensusVehicle | undefined, reason: string) => {
    if (prior === undefined) return;

    const vinUpper = prior.vin.toUpperCase();

    if (input.publishedVinSet.has(vinUpper) || input.keptVinSet.has(vinUpper)) return;
    input.keptVinSet.add(vinUpper);
    input.keptVehicles.push({ vin: prior.vin, reason, source: "two-list-conflict" });
  };

  const handledStocks = new Set<string>();

  for (const item of input.discrepancies) {
    const stockKey = item.stockNumber.trim().toUpperCase();

    if (stockKey.length > 0) {
      if (handledStocks.has(stockKey)) continue;
      handledStocks.add(stockKey);
    }

    if (item.kind === "enrichment-only") {
      enrichmentOnlyDroppedCount += 1;
      continue;
    }

    const priorByStockMatch = stockKey.length > 0 ? priorByStock.get(stockKey) : undefined;

    if (item.kind === "roster-only") {
      if (priorByStockMatch === undefined) {
        waitingForVinCount += 1;
      } else if (AuthoritativeRosterJoin.ymmAgrees(item, priorByStockMatch)) {
        const validVin = validCanonicalVin(priorByStockMatch.vin, priorByStockMatch.year);

        if (validVin !== null && !input.publishedVinSet.has(validVin)) {
          input.publishedVinSet.add(validVin);
          input.publishedEntries.push({
            identityKey: item.stockNumber,
            pageKey: `roster-confirmed::${input.yardCode}`,
            vehicle: priorByStockMatch,
          });
          confirmedFromPriorRoster += 1;
        }
      } else {
        conflictCount += 1;
        keepConflict(priorByStockMatch, `two-list-conflict:${item.stockNumber}:YMM mismatch`);
      }

      continue;
    }

    conflictCount += 1;
    keepConflict(
      priorByStockMatch ?? (item.vin !== null ? priorByVin.get(item.vin.toUpperCase()) : undefined),
      `two-list-conflict:${item.stockNumber}:${item.detail}`,
    );
  }

  return {
    confirmedFromPriorRoster,
    waitingForVinCount,
    enrichmentOnlyDroppedCount,
    conflictCount,
  };
}

export interface SliceReconcileResult {
  readonly preservedSlices: readonly PreservedSliceSummary[];
  readonly sliceUnsettledCount: number;
  readonly holdDetail: string | null;
}

export function reconcileUnreadableSlices(input: {
  readonly yardCode: string;
  readonly slices: readonly UnreadableSlice[];
  readonly priorCount: number;
  readonly priorSliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>;
  readonly priorYardVehicles: readonly CensusVehicle[];
  readonly publishedVinSet: ReadonlySet<string>;
  readonly keptVehicles: KeptVehicleRef[];
  readonly keptVinSet: Set<string>;
}): SliceReconcileResult {
  const preservedSlices: PreservedSliceSummary[] = [];
  let sliceUnsettledCount = 0;

  for (const slice of input.slices) {
    if (slice.advertisedCount === undefined) {
      return {
        preservedSlices,
        sliceUnsettledCount,
        holdDetail: `Unreadable slice "${slice.sliceKey}" for ${input.yardCode} is missing advertisedCount.`,
      };
    }

    const byKey =
      input.priorSliceIndex.get(
        `${input.yardCode.toLowerCase()}::${slice.sliceKey.toLowerCase()}`,
      ) ?? [];

    const sliceMake = slice.make?.trim().toUpperCase() ?? "";
    const sliceModel = slice.model?.trim().toUpperCase() ?? "";

    const matchedPriorList =
      byKey.length > 0
        ? byKey
        : sliceMake.length > 0
          ? input.priorYardVehicles.filter(
              (v) =>
                v.make.trim().toUpperCase() === sliceMake &&
                (sliceModel.length === 0 || v.model.trim().toUpperCase() === sliceModel),
            )
          : [];

    let keptFromSlice = 0;

    for (const priorVehicle of matchedPriorList) {
      const vinUpper = priorVehicle.vin.toUpperCase();

      if (input.publishedVinSet.has(vinUpper) || input.keptVinSet.has(vinUpper)) continue;
      input.keptVinSet.add(vinUpper);
      input.keptVehicles.push({
        vin: priorVehicle.vin,
        reason: `unreadable-slice:${slice.sliceKey}:${slice.reason}`,
        source: "unreadable-slice",
      });
      keptFromSlice += 1;
    }

    if (matchedPriorList.length < slice.advertisedCount) {
      return {
        preservedSlices,
        sliceUnsettledCount,
        holdDetail: `Unreadable slice "${slice.sliceKey}" for ${input.yardCode} advertised ${slice.advertisedCount} cars but matched only ${matchedPriorList.length} prior vehicle(s).`,
      };
    }

    const sliceUnsettled = Math.max(keptFromSlice, slice.advertisedCount);
    sliceUnsettledCount += sliceUnsettled;
    preservedSlices.push({
      sliceKey: slice.sliceKey,
      reason: slice.reason,
      keptVehicleCount: keptFromSlice,
      advertisedCount: slice.advertisedCount,
      unsettledRatioOfPrior: input.priorCount > 0 ? sliceUnsettled / input.priorCount : 1,
    });
  }

  return { preservedSlices, sliceUnsettledCount, holdDetail: null };
}
