import { Effect } from "effect";
import { proveCompleteRead, VerifiedYardOutcomes, type CompleteReadEvidence } from "./brand.ts";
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
import { validCanonicalVin, type ChunkStepState } from "./runner-step.ts";
import {
  SecondRead,
  SecondReadComparisonResult,
  SecondReadMode,
  toComparableVehicleView,
} from "./second-read.ts";

export interface FinalizeYardsSummary {
  readonly outcomes: readonly YardOutcome[];
  readonly finalVehicleParts: readonly VehiclePartRef[];
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly confirmedFromPriorRoster: number;
  readonly conflictCount: number;
}

interface RosterTotals {
  waitingForVin: number;
  enrichmentOnly: number;
  confirmed: number;
  conflicts: number;
}

interface YardCandidate {
  readonly evidence: Omit<CompleteReadEvidence, "crossYardConflict" | "maxUnsettledRatio">;
  readonly priorCount: number;
  readonly publishedEntries: readonly StagedVehicleEntry[];
  readonly keptVehicles: readonly KeptVehicleRef[];
  readonly preservedSlices: readonly PreservedSliceSummary[];
  readonly totalAccounted: number;
  readonly roster: {
    readonly confirmed: number;
    readonly waiting: number;
    readonly dropped: number;
  };
}

const norm = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase();

function groupByYard(entries: readonly StagedVehicleEntry[]) {
  const map = new Map<string, StagedVehicleEntry[]>();

  for (const e of entries) {
    const list = map.get(e.vehicle.locationCode);

    if (list === undefined) map.set(e.vehicle.locationCode, [e]);
    else list.push(e);
  }

  return map;
}

function dedupeByVin(entries: readonly StagedVehicleEntry[]): StagedVehicleEntry[] {
  const seen = new Set<string>();

  return entries.filter((e) => {
    const v = e.vehicle.vin.toUpperCase();

    if (seen.has(v)) return false;
    seen.add(v);

    return true;
  });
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
    ranClosing: true,
  };
}

function indexUniqueStocks(vehicles: readonly CensusVehicle[]) {
  const map = new Map<string, CensusVehicle>();
  const dupes = new Set<string>();

  for (const v of vehicles) {
    const key = norm(v.stockNumber);

    if (key.length === 0 || dupes.has(key)) continue;
    const prev = map.get(key);

    if (prev !== undefined && prev.vin.toUpperCase() !== v.vin.toUpperCase()) {
      map.delete(key);
      dupes.add(key);
    } else {
      map.set(key, v);
    }
  }

  return map;
}

function matchSlicePrior(
  yardCode: string,
  part: PartCompletenessRecord,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
  priorVehicles: readonly CensusVehicle[],
): readonly CensusVehicle[] {
  const byKey = sliceIndex.get(`${yardCode}::${part.partKey}`.toLowerCase());

  if (byKey !== undefined && byKey.length > 0) return byKey;

  const mk = norm(part.make);
  const md = norm(part.model);

  return mk.length === 0 && md.length === 0
    ? []
    : priorVehicles.filter(
        (v) =>
          (mk.length === 0 || norm(v.make) === mk) && (md.length === 0 || norm(v.model) === md),
      );
}

function findCrossYardConflicts(candidates: readonly YardCandidate[]): ReadonlySet<string> {
  const owner = new Map<string, string>();
  const conflicted = new Set<string>();

  const claim = (vin: string, year: number, code: string) => {
    const valid = validCanonicalVin(vin, year);

    if (valid === null) return;
    const prev = owner.get(valid);

    if (prev === undefined) owner.set(valid, code);
    else if (prev !== code) {
      conflicted.add(prev);
      conflicted.add(code);
    }
  };

  for (const c of candidates) {
    const code = c.evidence.yard.code;

    for (const e of c.publishedEntries) claim(e.vehicle.vin, e.vehicle.year, code);

    for (const k of c.keptVehicles) claim(k.vin, 2020, code);
  }

  return conflicted;
}

function evaluateYardRuleC<TState extends JsonValue | undefined>(ctx: {
  readonly yard: YardDefinition;
  readonly pagination: PaginationStructure;
  readonly yardOpening: readonly StagedVehicleEntry[];
  readonly yardClosing: readonly StagedVehicleEntry[];
  readonly stepState: ChunkStepState<TState>;
  readonly priorVehicles: readonly CensusVehicle[];
  readonly priorCount: number;
  readonly sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>;
  readonly totals: RosterTotals;
}): YardCandidate | YardOutcome {
  const { yard, stepState, priorVehicles, priorCount, totals } = ctx;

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
    stepState.closingCandidates.filter((c) => c.yardCode === yard.code),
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

    const match = stockMap.get(norm(item.stockNumber));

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
  const incompleteSlices: PartCompletenessRecord[] = [];
  let sliceUnsettled = 0;
  let unresolvedConflict = false;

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
      item.stockNumber.trim().length > 0 ? stockMap.get(norm(item.stockNumber)) : undefined;

    const matched =
      byStock ??
      (item.vin !== null ? priorVehicles.find((pv) => norm(pv.vin) === norm(item.vin)) : undefined);

    if (matched !== undefined)
      keepPrior(matched.vin, matched.year, item.detail, "two-list-conflict");
    else unresolvedConflict = true;
  }

  let totalsError: string | null = yardParts.some((p) => p.pageTotalFailed)
    ? `${yard.code}: page claimed total disagreed with unique vehicles read.`
    : null;

  for (const slice of sliceParts) {
    const unique = pubByPart.get(slice.partKey.toLowerCase()) ?? 0;

    const complete =
      slice.pagesCompleted > 0 &&
      !slice.failedOrIncomplete &&
      !slice.emptyUnconfirmed &&
      !slice.pageTotalFailed &&
      !slice.ambiguousJoin &&
      !slice.truncated &&
      slice.rejectedOrBadRows === 0 &&
      (slice.claimedTotal === null ||
        SecondRead.claimedTotalDisagreement(unique, slice.claimedTotal) === null);

    if (complete) {
      completePartKeys.add(slice.partKey);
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

  const totalRejected = yardParts.reduce((s, p) => s + p.rejectedOrBadRows, 0);

  const openingAccounted =
    ctx.yardOpening.length + confirmed + waiting + keptVehicles.length + totalRejected;

  const closingAccounted = publishedEntries.length + waiting + keptVehicles.length + totalRejected;

  const effectiveClaimedTotal =
    sr.ranClosing && yardPart.closingClaimedTotal !== null
      ? yardPart.closingClaimedTotal
      : yardPart.claimedTotal;

  const yardComplete =
    !yardPart.failedOrIncomplete &&
    !yardPart.emptyUnconfirmed &&
    !yardPart.pageTotalFailed &&
    !yardPart.ambiguousJoin &&
    !unresolvedConflict &&
    !yardPart.truncated &&
    yardPart.rejectedOrBadRows === 0 &&
    sr.closingFailedCars === 0 &&
    (yardPart.claimedTotal === null || openingAccounted === yardPart.claimedTotal) &&
    (!sr.ranClosing ||
      yardPart.closingClaimedTotal === null ||
      closingAccounted === yardPart.closingClaimedTotal);

  if (yardComplete) completePartKeys.add(YARD_PART_KEY);

  if (yardPart.emptyUnconfirmed && priorVehicles.length === 0) {
    return kept(
      "unreadable-opening",
      `Yard ${yard.code} had unconfirmed empty page.`,
      publishedEntries.length,
    );
  }

  const candidateGoneVins: string[] = [];

  for (const prior of priorVehicles) {
    const c = validCanonicalVin(prior.vin, prior.year);

    if (c === null || publishedVins.has(c) || keptVins.has(c)) continue;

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

    const inIncomplete = incompleteSlices.some(
      (s) =>
        norm(s.make).length > 0 &&
        norm(s.make) === norm(prior.make) &&
        (norm(s.model).length === 0 || norm(s.model) === norm(prior.model)),
    );

    if (inIncomplete) keepPrior(prior.vin, prior.year, "Incomplete slice.", "unreadable-slice");
    else candidateGoneVins.push(c);
  }

  const totalAccounted = publishedEntries.length + keptVehicles.length + waiting + totalRejected;

  if (totalsError === null && yardPart.claimedTotal !== null) {
    const err = SecondRead.claimedTotalDisagreement(openingAccounted, yardPart.claimedTotal);

    if (err !== null) totalsError = `${yard.code}: ${err}`;
  }

  if (totalsError === null && effectiveClaimedTotal !== null) {
    const err = SecondRead.claimedTotalDisagreement(totalAccounted, effectiveClaimedTotal);

    if (err !== null) totalsError = `${yard.code}: ${err}`;
  }

  const keptSlices = keptVehicles.filter((k) => k.source === "unreadable-slice").length;
  const keptConflicts = keptVehicles.filter((k) => k.source === "two-list-conflict").length;

  const unsettled =
    Math.max(keptSlices, sliceUnsettled, totalRejected) +
    Math.max(keptConflicts, conflictItems.length) +
    waiting +
    sr.closingFailedCars;

  const denom = Math.max(priorCount, totalAccounted);

  return {
    priorCount,
    publishedEntries,
    keptVehicles,
    preservedSlices,
    totalAccounted,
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

    for (const yard of input.yards) {
      const priorVehicles = input.priorState?.priorVehiclesByYard?.get(yard.code) ?? [];

      const res = evaluateYardRuleC({
        yard,
        pagination: input.pagination,
        yardOpening: openingByYard.get(yard.code) ?? [],
        yardClosing: closingByYard.get(yard.code) ?? [],
        stepState: input.stepState,
        priorVehicles,
        priorCount: Math.max(
          input.priorState?.priorCountsByYard.get(yard.code) ?? 0,
          priorVehicles.length,
        ),
        sliceIndex,
        totals,
      });

      if ("_tag" in res) outcomesByCode.set(yard.code, res);
      else candidates.push(res);
    }

    const sourceTotalError =
      input.stepState.sourceClaimedTotal !== null
        ? SecondRead.claimedTotalDisagreement(
            candidates.reduce((sum, c) => sum + c.totalAccounted, 0),
            input.stepState.sourceClaimedTotal,
          )
        : null;

    const conflicted = findCrossYardConflicts(candidates);
    const acceptedEntries: StagedVehicleEntry[] = [];

    for (const c of candidates) {
      const code = c.evidence.yard.code;

      const attempt = proveCompleteRead({
        ...c.evidence,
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
          keptVehicles: c.keptVehicles,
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
      waitingForVinCount: totals.waitingForVin,
      enrichmentOnlyDroppedCount: totals.enrichmentOnly,
      confirmedFromPriorRoster: totals.confirmed,
      conflictCount: totals.conflicts,
    };
  });
}
