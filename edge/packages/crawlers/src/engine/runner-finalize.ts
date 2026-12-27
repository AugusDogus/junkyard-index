import { Effect } from "effect";
import { proveCompleteRead, VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  EngineProgress,
  YARD_PART_KEY,
  type EnginePartStore,
  type PartCompletenessRecord,
  type PartStoreError,
  type RunKeyScope,
  type StagedVehicleEntry,
  type VehiclePartRef,
} from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  SecondReadPassedVerdict,
  type CensusVehicle,
  type JsonValue,
  type KeptVehicleRef,
  type KeptYardReason,
  type PageRequest,
  type PaginationStructure,
  type PreservedSliceSummary,
  type PriorRunSnapshot,
  type YardDefinition,
  type YardOutcome,
} from "./public.ts";
import {
  applyBadRowProtection,
  dedupeByVin,
  findCrossYardConflicts,
  groupByYard,
  indexUniqueStocks,
  matchSlicePrior,
  normUpper,
  priorBelongsToSlice,
  validCanonicalVin,
  type ChunkStepState,
  type RosterTotals,
  type YardCandidate,
} from "./runner-closing.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";

export interface FinalizeYardsSummary {
  readonly outcomes: readonly YardOutcome[];
  readonly finalVehicleParts: readonly VehiclePartRef[];
  readonly yardsMissingPriorCarList: readonly string[];
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly confirmedFromPriorRoster: number;
  readonly conflictCount: number;
}

function assembleSecondRead(
  yardCode: string,
  pagination: PaginationStructure,
  opening: readonly StagedVehicleEntry[],
  closing: readonly StagedVehicleEntry[],
  candidates: readonly PageRequest[],
  closingFailedKeys: ReadonlySet<string>,
  yardPart: PartCompletenessRecord,
) {
  const mode = SecondRead.deriveMode(pagination, {
    listingPageCount: yardPart.listingPages || candidates.length,
    observedCount: yardPart.observedRows,
    claimedTotal: yardPart.claimedTotal,
    truncated: yardPart.truncated,
  });

  if (SecondReadMode.$is("None")(mode)) {
    return {
      ok: true as const,
      verdict: SecondReadPassedVerdict.NotApplicable({ reason: mode.reason }),
      published: dedupeByVin(opening),
      closingFailedCars: 0,
      closingFailedPages: 0,
      hasUnreadMiddle: false,
      ranClosing: false,
    };
  }

  const isBookends = SecondReadMode.$is("Bookends")(mode);

  const expected =
    isBookends && candidates.length > 2
      ? [candidates[0], candidates[candidates.length - 1]].filter(
          (p): p is PageRequest => p !== undefined,
        )
      : candidates;

  const expectedKeys = new Set(expected.map((p) => p.key));
  const failedKeys = new Set([...expectedKeys].filter((k) => closingFailedKeys.has(k)));
  const completedKeys = new Set([...expectedKeys].filter((k) => !failedKeys.has(k)));
  const failedOpening = opening.filter((e) => failedKeys.has(e.pageKey));
  const openCmp = opening.filter((e) => completedKeys.has(e.pageKey));
  const closeCmp = closing.filter((e) => completedKeys.has(e.pageKey));

  if (
    expectedKeys.size > 0 &&
    (completedKeys.size === 0 ||
      (openCmp.length > 0 && closeCmp.length === 0 && !yardPart.confirmedEmptyClosing))
  ) {
    return {
      ok: false as const,
      reason: "empty-closing-unconfirmed" as const,
      detail: `Closing read for ${yardCode} returned 0 cars without confirmed-empty.`,
    };
  }

  const cmp = SecondRead.compare(
    openCmp.map((e) => toComparableVehicleView(e.vehicle)),
    closeCmp.map((e) => toComparableVehicleView(e.vehicle)),
  );

  if (SecondReadComparisonResult.$is("Drifted")(cmp)) {
    return { ok: false as const, reason: "second-read-drift" as const, detail: cmp.detail };
  }

  const hasUnreadMiddle =
    isBookends && candidates.some((c) => !completedKeys.has(c.key) && !failedKeys.has(c.key));

  return {
    ok: true as const,
    verdict: SecondReadPassedVerdict.Passed({
      removed: cmp.removed,
      added: cmp.added,
      changed: cmp.changed,
      tolerance: cmp.tolerance,
    }),
    published: isBookends
      ? dedupeByVin([
          ...SecondRead.publishBookendClosing(opening, closeCmp, completedKeys, hasUnreadMiddle),
          ...failedOpening,
        ])
      : dedupeByVin([...closeCmp, ...failedOpening]),
    closingFailedCars: failedOpening.length,
    closingFailedPages: failedKeys.size,
    hasUnreadMiddle,
    ranClosing: true,
  };
}

function evaluateYardRuleC<TState extends JsonValue | undefined>(ctx: {
  readonly yard: YardDefinition;
  readonly pagination: PaginationStructure;
  readonly yardOpening: readonly StagedVehicleEntry[];
  readonly yardClosing: readonly StagedVehicleEntry[];
  readonly stepState: ChunkStepState<TState>;
  readonly priorVehicles: readonly CensusVehicle[];
  readonly priorCount: number;
  readonly hasPriorCarList: boolean;
  readonly hasPriorSlicesForYard: boolean;
  readonly hasSourceTotal: boolean;
  readonly sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>;
  readonly totals: RosterTotals;
}): YardCandidate | YardOutcome {
  const { yard, stepState, priorVehicles, priorCount, totals } = ctx;

  const priorCarListMissing =
    !ctx.hasPriorCarList || (priorCount > 0 && priorVehicles.length === 0);

  const kept = (reason: KeptYardReason, detail: string, observedCount: number | null) =>
    VerifiedYardOutcomes.kept({ code: yard.code, reason, detail, priorCount, observedCount });

  const guard = stepState.guardFailures.find((e) => e.yardCode === yard.code);

  if (guard !== undefined) return kept("owner-or-config-changed", guard.detail, null);

  const blocked = stepState.transportBlockedYards.find((e) => e.yardCode === yard.code);

  if (blocked !== undefined) return kept(blocked.reason, blocked.detail, null);

  const yardParts = stepState.partRecords.filter((r) => r.yardCode === yard.code);
  const yardPart = yardParts.find((r) => r.partKey === YARD_PART_KEY);
  const sliceParts = yardParts.filter((r) => r.partKey !== YARD_PART_KEY);

  if (yardPart === undefined || yardPart.pagesCompleted === 0) {
    return kept("no-pages-visited", `No page completed for ${yard.code}.`, null);
  }

  const sr = assembleSecondRead(
    yard.code,
    ctx.pagination,
    ctx.yardOpening,
    ctx.yardClosing,
    stepState.closingCandidates.filter((c) => c.yardCode === yard.code || c.yardCode === undefined),
    stepState.closingFailedPageKeys,
    yardPart,
  );

  if (!sr.ok) return kept(sr.reason, sr.detail, ctx.yardOpening.length);

  const publishedEntries = [...sr.published];
  const publishedVins = new Set(publishedEntries.map((e) => e.vehicle.vin.toUpperCase()));
  const openDisc = stepState.enrichmentDiscrepancies.filter((d) => d.yardCode === yard.code);

  const closeDisc = stepState.closingEnrichmentDiscrepancies.filter(
    (d) => d.yardCode === yard.code,
  );

  const activeDisc = sr.ranClosing && closeDisc.length > 0 ? closeDisc : openDisc;
  const stockMap = indexUniqueStocks([...priorVehicles, ...ctx.yardOpening.map((e) => e.vehicle)]);
  const conflictItems: typeof activeDisc = [];
  let confirmed = 0;
  let waiting = 0;
  let dropped = 0;

  for (const item of activeDisc) {
    if (item.kind === "enrichment-only") {
      dropped += 1;
      continue;
    }

    if (item.kind === "conflict") {
      conflictItems.push(item);
      continue;
    }

    const match = stockMap.get(normUpper(item.stockNumber));

    const c =
      match !== undefined && AuthoritativeRosterJoin.ymmAgrees(item, match)
        ? validCanonicalVin(match.vin, match.year)
        : null;

    if (match !== undefined && c !== null) {
      if (!publishedVins.has(c)) {
        publishedVins.add(c);
        publishedEntries.push({
          identityKey: item.stockNumber,
          pageKey: "prior-roster-confirmed",
          partKey: YARD_PART_KEY,
          vehicle: c === match.vin ? match : { ...match, vin: c },
        });
        confirmed += 1;
      }
    } else {
      waiting += 1;
    }
  }

  totals.waitingForVin += waiting;
  totals.enrichmentOnly += dropped;
  totals.confirmed += confirmed;
  totals.conflicts += conflictItems.length;

  const enrichDenom = Math.max(priorCount, publishedEntries.length + dropped);

  if (
    dropped > ENGINE_LIMITS.secondReadMinTolerance &&
    enrichDenom > 0 &&
    dropped / enrichDenom > ENGINE_LIMITS.unreadableSliceMaxRatio
  ) {
    return kept(
      "unsettled-share-cap-exceeded",
      `Yard ${yard.code} roster dropped ${dropped}/${enrichDenom} cars still in enrichment API.`,
      publishedEntries.length,
    );
  }

  const pubByPart = new Map<string, number>();

  for (const e of publishedEntries) {
    const k = e.partKey.toLowerCase();
    pubByPart.set(k, (pubByPart.get(k) ?? 0) + 1);
  }

  const keptVehicles: KeptVehicleRef[] = [];
  const keptVins = new Set<string>();
  const preservedSlices: PreservedSliceSummary[] = [];
  const completePartKeys = new Set<string>();
  const completeSlices: PartCompletenessRecord[] = [];
  const incompleteSlices: PartCompletenessRecord[] = [];
  let sliceUnsettled = 0;
  let unresolvedConflict = false;

  const twoCompleteReadsAgreed = (part: PartCompletenessRecord): boolean =>
    sr.ranClosing &&
    !sr.hasUnreadMiddle &&
    sr.closingFailedPages === 0 &&
    !part.closingBlankOrUnreadable &&
    !yardPart.closingBlankOrUnreadable &&
    part.sawLastPage &&
    part.sawLastPageClosing;

  const keepPrior = (
    vin: string,
    year: number,
    reason: string,
    source: "unreadable-slice" | "two-list-conflict",
  ) => {
    const c = validCanonicalVin(vin, year);

    if (c === null || publishedVins.has(c) || keptVins.has(c)) return false;
    keptVins.add(c);
    keptVehicles.push({ vin: c, reason, source });

    return true;
  };

  for (const item of conflictItems) {
    const byStock =
      item.stockNumber.trim().length > 0 ? stockMap.get(normUpper(item.stockNumber)) : undefined;

    const matched =
      byStock ??
      (item.vin !== null
        ? priorVehicles.find((pv) => normUpper(pv.vin) === normUpper(item.vin))
        : undefined);

    if (matched !== undefined)
      keepPrior(matched.vin, matched.year, item.detail, "two-list-conflict");
    else unresolvedConflict = true;
  }

  let totalsError: string | null = yardParts.some((p) => p.pageTotalFailed)
    ? `${yard.code}: page claimed total disagreed with unique vehicles read.`
    : null;

  for (const slice of sliceParts) {
    const unique = (pubByPart.get(slice.partKey.toLowerCase()) ?? 0) + slice.crossSliceObserved;

    const exactSliceTotal =
      slice.claimedTotal !== null && unique + slice.rejectedOrBadRows === slice.claimedTotal;

    const noTotalSliceProved =
      slice.claimedTotal === null &&
      (yardPart.claimedTotal !== null || twoCompleteReadsAgreed(slice));

    const complete =
      slice.pagesCompleted > 0 &&
      !slice.failedOrIncomplete &&
      !slice.emptyUnconfirmed &&
      !slice.pageTotalFailed &&
      !slice.pageTotalShortfall &&
      !slice.ambiguousJoin &&
      !slice.truncated &&
      (exactSliceTotal || noTotalSliceProved);

    if (complete) {
      completePartKeys.add(slice.partKey);
      completeSlices.push(slice);
      continue;
    }

    incompleteSlices.push(slice);
    const matched = matchSlicePrior(yard.code, slice, ctx.sliceIndex, priorVehicles);

    if (slice.failedOrIncomplete) {
      if (slice.claimedTotal === null || matched.length < slice.claimedTotal) {
        return kept(
          "unreadable-slice-unmatched-prior",
          `Unreadable slice "${slice.partKey}" matched ${matched.length}/${String(slice.claimedTotal)} prior cars.`,
          publishedEntries.length,
        );
      }

      let sliceKept = 0;

      for (const pv of matched) {
        if (keepPrior(pv.vin, pv.year, slice.reason ?? "Unreadable slice.", "unreadable-slice")) {
          sliceKept += 1;
        }
      }

      const share = Math.max(matched.length, slice.claimedTotal);
      sliceUnsettled += share;
      preservedSlices.push({
        sliceKey: slice.partKey,
        reason: slice.reason ?? "Unreadable slice.",
        keptVehicleCount: sliceKept,
        advertisedCount: slice.claimedTotal,
        unsettledRatioOfPrior: priorCount > 0 ? share / priorCount : 1,
      });
      continue;
    }

    for (const pv of matched) {
      keepPrior(pv.vin, pv.year, slice.reason ?? "Incomplete slice.", "unreadable-slice");
    }

    if (slice.emptyUnconfirmed && unique === 0 && matched.length === 0) {
      return kept(
        "unreadable-opening",
        `Slice "${slice.partKey}" empty unconfirmed.`,
        publishedEntries.length,
      );
    }

    if (totalsError === null && slice.claimedTotal !== null) {
      const err = SecondRead.claimedTotalDisagreement(
        unique + slice.rejectedOrBadRows,
        slice.claimedTotal,
      );

      if (err !== null) totalsError = `${yard.code} slice "${slice.partKey}": ${err}`;
    }
  }

  const yardBadRows = stepState.badRows.filter((b) => b.yardCode === yard.code);

  applyBadRowProtection({
    yardCode: yard.code,
    badRows: yardBadRows,
    sliceParts,
    sliceIndex: ctx.sliceIndex,
    priorVehicles,
    keepPrior,
  });

  const keptConflicts = keptVehicles.filter((k) => k.source === "two-list-conflict").length;
  const totalRejected = yardParts.reduce((s, p) => s + p.rejectedOrBadRows, 0);

  const openingAccounted =
    ctx.yardOpening.length + confirmed + waiting + totalRejected + sliceUnsettled + keptConflicts;

  const closingAccounted =
    publishedEntries.length + waiting + totalRejected + sliceUnsettled + keptConflicts;

  const effectiveClaimedTotal =
    sr.ranClosing && yardPart.closingClaimedTotal !== null
      ? yardPart.closingClaimedTotal
      : yardPart.claimedTotal;

  const yardComplete =
    !yardPart.failedOrIncomplete &&
    !yardPart.emptyUnconfirmed &&
    !yardPart.pageTotalFailed &&
    !yardPart.pageTotalShortfall &&
    !yardPart.ambiguousJoin &&
    !unresolvedConflict &&
    !yardPart.truncated &&
    sr.closingFailedCars === 0 &&
    (yardPart.claimedTotal === null || openingAccounted === yardPart.claimedTotal) &&
    (!sr.ranClosing ||
      yardPart.closingClaimedTotal === null ||
      closingAccounted === yardPart.closingClaimedTotal);

  const yardTwoReadProved = twoCompleteReadsAgreed(yardPart);

  const deferredSourceTotalProof =
    yardPart.claimedTotal === null && !yardTwoReadProved && ctx.hasSourceTotal;

  if (yardComplete && (yardPart.claimedTotal !== null || yardTwoReadProved || ctx.hasSourceTotal)) {
    completePartKeys.add(YARD_PART_KEY);
  }

  if (yardPart.emptyUnconfirmed && priorVehicles.length === 0) {
    return kept(
      "unreadable-opening",
      `Yard ${yard.code} had unconfirmed empty page.`,
      publishedEntries.length,
    );
  }

  const isSliced = sliceParts.length > 0 || ctx.hasPriorSlicesForYard;
  const candidateGoneVins: string[] = [];

  for (const prior of priorVehicles) {
    const c = validCanonicalVin(prior.vin, prior.year);

    if (c === null || publishedVins.has(c) || keptVins.has(c) || priorCarListMissing) continue;

    if (!yardComplete) {
      keepPrior(
        prior.vin,
        prior.year,
        yardPart.ambiguousJoin
          ? "Two-list conflict."
          : (yardPart.reason ?? "Incomplete yard read."),
        yardPart.ambiguousJoin ? "two-list-conflict" : "unreadable-slice",
      );
      continue;
    }

    if (isSliced) {
      if (incompleteSlices.some((s) => priorBelongsToSlice(yard.code, prior, s, ctx.sliceIndex))) {
        keepPrior(prior.vin, prior.year, "Incomplete slice.", "unreadable-slice");
        continue;
      }

      if (completeSlices.some((s) => priorBelongsToSlice(yard.code, prior, s, ctx.sliceIndex))) {
        candidateGoneVins.push(c);
      } else if (yardPart.claimedTotal !== null || ctx.hasSourceTotal) {
        candidateGoneVins.push(c);
      } else {
        keepPrior(
          prior.vin,
          prior.year,
          "Part missing from tonight's menu without complete yard total.",
          "unreadable-slice",
        );
      }

      continue;
    }

    if (yardPart.claimedTotal === null && !yardTwoReadProved && !ctx.hasSourceTotal) {
      keepPrior(
        prior.vin,
        prior.year,
        "No stated total without two complete reads to last page.",
        "unreadable-slice",
      );
      continue;
    }

    candidateGoneVins.push(c);
  }

  const totalAccounted = closingAccounted;

  if (totalsError === null && yardPart.claimedTotal !== null) {
    const err = SecondRead.claimedTotalDisagreement(openingAccounted, yardPart.claimedTotal);

    if (err !== null) totalsError = `${yard.code}: ${err}`;
  }

  if (totalsError === null && effectiveClaimedTotal !== null) {
    const err = SecondRead.claimedTotalDisagreement(totalAccounted, effectiveClaimedTotal);

    if (err !== null) totalsError = `${yard.code}: ${err}`;
  }

  const nonFailedRejected = yardParts
    .filter((p) => !p.failedOrIncomplete)
    .reduce((s, p) => s + p.rejectedOrBadRows, 0);

  const keptSlices = keptVehicles.filter((k) => k.source === "unreadable-slice").length;

  const unresolvedWithoutKept =
    Math.max(keptConflicts, conflictItems.length) + waiting + sr.closingFailedCars;

  const unsettled =
    Math.max(keptSlices, sliceUnsettled + nonFailedRejected) + unresolvedWithoutKept;

  const denom = Math.max(priorCount, totalAccounted);

  return {
    priorCount,
    publishedEntries,
    keptVehicles,
    preservedSlices,
    totalAccounted,
    observedForSourceTotal: publishedEntries.length + waiting + totalRejected,
    deferredSourceTotalProof,
    unresolvedWithoutKept,
    roster: { confirmed, waiting, dropped },
    evidence: {
      yard,
      pagesCompleted: yardPart.pagesCompleted,
      hasCarsOrConfirmedEmpty:
        publishedEntries.length + keptVehicles.length > 0 ||
        (yardPart.confirmedEmpty &&
          totalRejected === 0 &&
          !yardPart.emptyUnconfirmed &&
          !yardPart.failedOrIncomplete),
      secondRead: sr.verdict,
      completePartKeys,
      candidateGoneVins,
      priorCarListMissing,
      unsettledShareRatio: denom > 0 ? unsettled / denom : unsettled > 0 ? 1 : 0,
      unsettledHoldReason:
        activeDisc.length > 0 ? "unsettled-share-cap-exceeded" : "unreadable-slice-cap-exceeded",
      totalsError,
      totalCoverage: publishedEntries.length + keptVehicles.length,
    },
  };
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
    const openingByYard = groupByYard(input.openingEntries);
    const closingByYard = groupByYard(input.closingEntries);
    const sliceIndex = new Map<string, readonly CensusVehicle[]>();

    for (const [k, v] of input.priorState?.priorVehiclesByYardSlice ?? []) {
      sliceIndex.set(k.toLowerCase(), v);
    }

    const outcomesByCode = new Map<string, YardOutcome>();
    const candidates: YardCandidate[] = [];

    const totals: RosterTotals = {
      waitingForVin: 0,
      enrichmentOnly: 0,
      confirmed: 0,
      conflicts: 0,
    };

    const hasSourceTotal = input.stepState.sourceClaimedTotal !== null;
    const yardsMissingPriorCarList: string[] = [];

    for (const yard of input.yards) {
      const hasPriorCarList = input.priorState?.priorVehiclesByYard?.has(yard.code) === true;
      const priorVehicles = input.priorState?.priorVehiclesByYard?.get(yard.code) ?? [];

      const priorCount = Math.max(
        input.priorState?.priorCountsByYard.get(yard.code) ?? 0,
        priorVehicles.length,
      );

      if (!hasPriorCarList || (priorCount > 0 && priorVehicles.length === 0)) {
        yardsMissingPriorCarList.push(yard.code);
      }

      const prefix = `${yard.code}::`.toLowerCase();
      const hasPriorSlicesForYard = [...sliceIndex.keys()].some((k) => k.startsWith(prefix));

      const res = evaluateYardRuleC({
        yard,
        pagination: input.pagination,
        yardOpening: openingByYard.get(yard.code) ?? [],
        yardClosing: closingByYard.get(yard.code) ?? [],
        stepState: input.stepState,
        priorVehicles,
        priorCount,
        hasPriorCarList,
        hasPriorSlicesForYard,
        hasSourceTotal,
        sliceIndex,
        totals,
      });

      if ("_tag" in res) outcomesByCode.set(yard.code, res);
      else candidates.push(res);
    }

    const effectiveSourceTotal =
      input.stepState.closingSourceClaimedTotal ?? input.stepState.sourceClaimedTotal;

    const sumAccounted = candidates.reduce((sum, c) => sum + c.totalAccounted, 0);
    const sumObserved = candidates.reduce((sum, c) => sum + c.observedForSourceTotal, 0);

    const sourceTotalError =
      effectiveSourceTotal !== null && candidates.length === input.yards.length
        ? SecondRead.claimedTotalDisagreement(sumAccounted, effectiveSourceTotal)
        : null;

    const sourceSumExact =
      effectiveSourceTotal !== null &&
      candidates.length === input.yards.length &&
      sumObserved === effectiveSourceTotal;

    const conflicted = findCrossYardConflicts(
      candidates.map((c) => ({
        code: c.evidence.yard.code,
        publishedEntries: c.publishedEntries,
        keptVehicles: c.keptVehicles,
      })),
    );

    const acceptedEntries: StagedVehicleEntry[] = [];

    for (const c of candidates) {
      const code = c.evidence.yard.code;
      let candidateGone = c.evidence.candidateGoneVins;
      let keptList = c.keptVehicles;
      let ratio = c.evidence.unsettledShareRatio;

      if (c.deferredSourceTotalProof && !sourceSumExact && candidateGone.length > 0) {
        const extraKept: KeptVehicleRef[] = candidateGone.map((vin) => ({
          vin,
          reason: "Combined multi-yard total short of exact sum; keeping unseen car.",
          source: "unreadable-slice",
        }));

        keptList = [...keptList, ...extraKept];
        candidateGone = [];
        const denom = Math.max(c.priorCount, c.totalAccounted + extraKept.length);
        const unsettled = keptList.length + c.unresolvedWithoutKept;
        ratio = denom > 0 ? unsettled / denom : unsettled > 0 ? 1 : 0;
      }

      const attempt = proveCompleteRead({
        ...c.evidence,
        candidateGoneVins: candidateGone,
        unsettledShareRatio: ratio,
        totalCoverage: c.publishedEntries.length + keptList.length,
        maxUnsettledRatio: ENGINE_LIMITS.unreadableSliceMaxRatio,
        totalsError: c.evidence.totalsError ?? sourceTotalError,
        crossYardConflict: conflicted.has(code),
      });

      if (!attempt.ok) {
        outcomesByCode.set(
          code,
          VerifiedYardOutcomes.kept({
            code,
            reason: attempt.reason,
            detail: attempt.detail,
            priorCount: c.priorCount,
            observedCount: c.publishedEntries.length,
          }),
        );
        continue;
      }

      acceptedEntries.push(...c.publishedEntries);
      outcomesByCode.set(
        code,
        VerifiedYardOutcomes.accepted({
          proof: attempt.proof,
          yard: c.evidence.yard,
          observedCount: c.publishedEntries.length,
          keptVehicles: keptList,
          preservedSlices: c.preservedSlices,
          confirmedFromPriorRoster: c.roster.confirmed,
          waitingForVinCount: c.roster.waiting,
          enrichmentOnlyDroppedCount: c.roster.dropped,
        }),
      );
    }

    const outcomes: YardOutcome[] = input.yards
      .map((y) => outcomesByCode.get(y.code))
      .filter((o): o is YardOutcome => o !== undefined);

    const knownCodes = new Set(input.yards.map((y) => y.code));

    for (const code of new Set([
      ...(input.priorState?.priorCountsByYard.keys() ?? []),
      ...(input.priorState?.priorVehiclesByYard?.keys() ?? []),
    ])) {
      if (knownCodes.has(code)) continue;

      outcomes.push(
        VerifiedYardOutcomes.kept({
          code,
          reason: "no-pages-visited",
          detail: `Prior yard "${code}" vanished from source roster.`,
          priorCount: Math.max(
            input.priorState?.priorCountsByYard.get(code) ?? 0,
            input.priorState?.priorVehiclesByYard?.get(code)?.length ?? 0,
          ),
          observedCount: null,
        }),
      );
    }

    const finalVehicleParts: VehiclePartRef[] = [];

    for (let i = 0; i < acceptedEntries.length; i += ENGINE_LIMITS.maxVehiclesPerPart) {
      finalVehicleParts.push(
        yield* EngineProgress.writeVehiclePart(
          input.partStore,
          input.scope,
          input.stepState.vehicleParts.length + finalVehicleParts.length,
          acceptedEntries.slice(i, i + ENGINE_LIMITS.maxVehiclesPerPart),
          "opening",
        ),
      );
    }

    return {
      outcomes,
      finalVehicleParts,
      yardsMissingPriorCarList,
      waitingForVinCount: totals.waitingForVin,
      enrichmentOnlyDroppedCount: totals.enrichmentOnly,
      confirmedFromPriorRoster: totals.confirmed,
      conflictCount: totals.conflicts,
    };
  });
}
