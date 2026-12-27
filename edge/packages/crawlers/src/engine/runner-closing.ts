import { createHash } from "node:crypto";
import type { CompleteReadEvidence } from "./brand.ts";
import { inventoryVin } from "../inventory-vin.ts";
import {
  YARD_PART_KEY,
  type BadRowRecord,
  type CompletedPageReceipt,
  type EngineCounts,
  type ObservedVinEntry,
  type ObservedVinPartRef,
  type PartCompletenessRecord,
  type ReceiptPartRef,
  type StagedVehicleEntry,
  type TransportBlockedYard,
  type VehiclePartRef,
} from "./progress.ts";
import type {
  BadRowHint,
  CensusVehicle,
  JsonValue,
  KeptVehicleRef,
  PageBody,
  PaginationStructure,
  PageRequest,
  PreservedSliceSummary,
  RosterEnrichmentDiscrepancy,
  SourceDefinition,
  YardDefinition,
  YardGuardFailure,
} from "./public.ts";
import { SecondRead, SecondReadMode } from "./second-read.ts";

export interface RosterTotals {
  waitingForVin: number;
  enrichmentOnly: number;
  confirmed: number;
  conflicts: number;
}

export interface YardCandidate {
  readonly evidence: Omit<CompleteReadEvidence, "crossYardConflict" | "maxUnsettledRatio">;
  readonly priorCount: number;
  readonly publishedEntries: readonly StagedVehicleEntry[];
  readonly keptVehicles: readonly KeptVehicleRef[];
  readonly preservedSlices: readonly PreservedSliceSummary[];
  readonly totalAccounted: number;
  readonly observedForSourceTotal: number;
  readonly deferredSourceTotalProof: boolean;
  readonly unresolvedWithoutKept: number;
  readonly roster: {
    readonly confirmed: number;
    readonly waiting: number;
    readonly dropped: number;
  };
}

export interface RejectedVehicleDiagnostic {
  readonly yardCode: string;
  readonly reason: string;
  readonly vin: string | null;
}

export type MutableRecord<T> = { -readonly [K in keyof T]: T[K] };

export interface ChunkStepState<TState extends JsonValue | undefined> {
  readonly waiting: PageRequest[];
  readonly doneKeySet: Set<string>;
  readonly pageAttempts: Record<string, number>;
  readonly closingCandidates: PageRequest[];
  readonly closingFailedPageKeys: Set<string>;
  readonly partRecords: MutableRecord<PartCompletenessRecord>[];
  readonly badRows: BadRowRecord[];
  readonly enrichmentDiscrepancies: RosterEnrichmentDiscrepancy[];
  readonly closingEnrichmentDiscrepancies: RosterEnrichmentDiscrepancy[];
  readonly guardFailures: YardGuardFailure[];
  readonly transportBlockedYards: TransportBlockedYard[];
  readonly discoveredYards: YardDefinition[];
  readonly stagedOpeningVehicles: StagedVehicleEntry[];
  readonly stagedClosingVehicles: StagedVehicleEntry[];
  readonly stagedObservedVins: ObservedVinEntry[];
  readonly stagedReceipts: CompletedPageReceipt[];
  readonly vehicleParts: VehiclePartRef[];
  readonly closingVehicleParts: VehiclePartRef[];
  readonly observedVinParts: ObservedVinPartRef[];
  readonly receiptParts: ReceiptPartRef[];
  readonly seenOpeningVinsByYard: Map<string, Set<string>>;
  readonly seenOpeningVinsByYardPart: Map<string, Set<string>>;
  readonly rejectedDetails: RejectedVehicleDiagnostic[];
  counts: EngineCounts;
  sourceClaimedTotal: number | null;
  closingSourceClaimedTotal: number | null;
  sourceState: TState;
  cachedEmptyRetries: number;
  cachedEmptyPreserved: number;
  pagesExecutedThisChunk: number;
}

export const normUpper = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase();

export function groupByYard(entries: readonly StagedVehicleEntry[]) {
  const map = new Map<string, StagedVehicleEntry[]>();

  for (const e of entries) {
    const list = map.get(e.vehicle.locationCode);

    if (list === undefined) map.set(e.vehicle.locationCode, [e]);
    else list.push(e);
  }

  return map;
}

export function dedupeByVin(entries: readonly StagedVehicleEntry[]): StagedVehicleEntry[] {
  const seen = new Set<string>();

  return entries.filter((e) => {
    const v = e.vehicle.vin.toUpperCase();

    if (seen.has(v)) return false;
    seen.add(v);

    return true;
  });
}

export function indexUniqueStocks(vehicles: readonly CensusVehicle[]) {
  const map = new Map<string, CensusVehicle>();
  const dupes = new Set<string>();

  for (const v of vehicles) {
    const key = normUpper(v.stockNumber);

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

export function priorBelongsToSlice(
  yardCode: string,
  prior: CensusVehicle,
  part: PartCompletenessRecord,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
): boolean {
  const byKey = sliceIndex.get(`${yardCode}::${part.partKey}`.toLowerCase());

  if (byKey !== undefined && byKey.some((v) => normUpper(v.vin) === normUpper(prior.vin))) {
    return true;
  }

  const mk = normUpper(part.make);
  const md = normUpper(part.model);

  return (
    mk.length > 0 &&
    normUpper(prior.make) === mk &&
    (md.length === 0 || normUpper(prior.model) === md)
  );
}

export function matchSlicePrior(
  yardCode: string,
  part: PartCompletenessRecord,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
  priorVehicles: readonly CensusVehicle[],
): readonly CensusVehicle[] {
  const byKey = sliceIndex.get(`${yardCode}::${part.partKey}`.toLowerCase());

  if (byKey !== undefined && byKey.length > 0) return byKey;

  const mk = normUpper(part.make);
  const md = normUpper(part.model);

  return mk.length === 0 && md.length === 0
    ? []
    : priorVehicles.filter(
        (v) =>
          (mk.length === 0 || normUpper(v.make) === mk) &&
          (md.length === 0 || normUpper(v.model) === md),
      );
}

export function findCrossYardConflicts(
  candidates: readonly {
    readonly code: string;
    readonly publishedEntries: readonly StagedVehicleEntry[];
    readonly keptVehicles: readonly { readonly vin: string }[];
  }[],
): ReadonlySet<string> {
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
    for (const e of c.publishedEntries) claim(e.vehicle.vin, e.vehicle.year, c.code);

    for (const k of c.keptVehicles) claim(k.vin, 2020, c.code);
  }

  return conflicted;
}

export function applyBadRowProtection(input: {
  readonly yardCode: string;
  readonly badRows: readonly BadRowRecord[];
  readonly sliceParts: readonly PartCompletenessRecord[];
  readonly sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>;
  readonly priorVehicles: readonly CensusVehicle[];
  readonly keepPrior: (
    vin: string,
    year: number,
    reason: string,
    source: "unreadable-slice" | "two-list-conflict",
  ) => boolean;
}): void {
  const { yardCode, badRows, sliceParts, sliceIndex, priorVehicles, keepPrior } = input;

  for (const bad of badRows) {
    let partPrior: readonly CensusVehicle[] = priorVehicles;

    if (bad.partKey !== YARD_PART_KEY) {
      const slice = sliceParts.find((s) => s.partKey.toLowerCase() === bad.partKey.toLowerCase());

      if (slice !== undefined) {
        partPrior = matchSlicePrior(yardCode, slice, sliceIndex, priorVehicles);
      }
    }

    const stockTok = normUpper(bad.stockNumber);
    const vinTok = normUpper(bad.partialVin ?? bad.vin);
    const hasStock = stockTok.length > 0;
    const hasPartialVin = vinTok.length > 0;

    if (hasStock || hasPartialVin) {
      for (const pv of partPrior) {
        const stockHit = hasStock && normUpper(pv.stockNumber) === stockTok;

        const vinHit =
          hasPartialVin &&
          (normUpper(pv.vin) === vinTok ||
            (vinTok.length >= 6 && normUpper(pv.vin).includes(vinTok)));

        if (stockHit || vinHit) {
          keepPrior(
            pv.vin,
            pv.year,
            `Bad row matched stock/VIN: ${bad.reason}`,
            "unreadable-slice",
          );
        }
      }

      // Tier 1 matched or unmatched: never fall through to protect everybody.
      continue;
    }

    const hasYear = bad.year !== null;
    const mk = normUpper(bad.make);
    const md = normUpper(bad.model);
    const hasMake = mk.length > 0;
    const hasModel = md.length > 0;

    if (hasYear || hasMake || hasModel) {
      for (const pv of partPrior) {
        if (
          (!hasYear || pv.year === bad.year) &&
          (!hasMake || normUpper(pv.make) === mk) &&
          (!hasModel || normUpper(pv.model) === md)
        ) {
          keepPrior(pv.vin, pv.year, `Bad row matched YMM: ${bad.reason}`, "unreadable-slice");
        }
      }

      continue;
    }

    // Tier 3: no usable fields -> protects every unseen prior car in that part.
    for (const pv of partPrior) {
      keepPrior(
        pv.vin,
        pv.year,
        `Unusable bad row protected part: ${bad.reason}`,
        "unreadable-slice",
      );
    }
  }
}

export function recordRejection<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  yardCode: string,
  partKey: string,
  reason: string,
  vin: string | null,
  targets: readonly string[],
  identityKey?: string,
  hint?: BadRowHint,
): void {
  state.counts = { ...state.counts, rejected: state.counts.rejected + 1 };
  state.rejectedDetails.push({ yardCode, reason, vin });

  const cleanVin = vin !== null && vin.trim().length > 0 ? vin.trim().toUpperCase() : null;
  const cleanStock = hint?.stockNumber?.trim() ? hint.stockNumber.trim() : null;
  const cleanPartialVin = hint?.partialVin?.trim() ? hint.partialVin.trim().toUpperCase() : null;
  const cleanMake = hint?.make?.trim() ? hint.make.trim() : null;
  const cleanModel = hint?.model?.trim() ? hint.model.trim() : null;

  for (const t of targets) {
    getPart(state.partRecords, t, partKey).rejectedOrBadRows += 1;
    state.badRows.push({
      yardCode: t,
      partKey,
      vin: cleanVin,
      stockNumber: cleanStock,
      partialVin: cleanPartialVin,
      year: hint?.year ?? null,
      make: cleanMake,
      model: cleanModel,
      reason,
    });
  }

  if (cleanVin !== null) {
    state.stagedObservedVins.push({
      vin: cleanVin,
      yardCode,
      identityKey: identityKey?.trim() ?? "",
      accepted: false,
      rejectionReason: reason,
    });
  }
}

export function recordReceipt<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  page: PageRequest,
  body: PageBody,
  rowCount: number,
  claimedTotal: number | null,
  completedAt: number,
): void {
  const requestSha256 = createHash("sha256")
    .update(JSON.stringify([page.key, page.method ?? "GET", page.url, page.body ?? null]))
    .digest("hex");

  state.stagedReceipts.push({
    key: page.key,
    kind: page.kind,
    yardCode: page.yardCode ?? null,
    sliceKey: page.slice?.key ?? null,
    requestSha256,
    bodySha256: body.sha256,
    bytes: body.bytes,
    rowCount,
    claimedTotal,
    status: body.status,
    cfCacheStatus: body.cache.cfCacheStatus,
    ageSeconds: body.cache.ageSeconds,
    completedAt,
  });
  state.doneKeySet.add(page.key);
  state.counts = {
    ...state.counts,
    pagesDone: state.counts.pagesDone + 1,
    totalBytes: state.counts.totalBytes + body.bytes,
  };
  state.pagesExecutedThisChunk += 1;
}

export function validCanonicalVin(vin: string, year: number): string | null {
  const canonical = inventoryVin(vin, String(year));

  return canonical === null || /^(.)\1+$/u.test(canonical) ? null : canonical;
}

export function resolveAllYards<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  discovered: readonly YardDefinition[],
): readonly YardDefinition[] {
  return definition.yards.kind === "static" ? definition.yards.yards : discovered;
}

export function getPart(
  records: MutableRecord<PartCompletenessRecord>[],
  yardCode: string,
  partKey: string,
): MutableRecord<PartCompletenessRecord> {
  const lower = partKey.toLowerCase();
  const found = records.find((r) => r.yardCode === yardCode && r.partKey.toLowerCase() === lower);

  if (found !== undefined) return found;

  const created: MutableRecord<PartCompletenessRecord> = {
    yardCode,
    partKey,
    make: null,
    model: null,
    pagesCompleted: 0,
    listingPages: 0,
    observedRows: 0,
    crossSliceObserved: 0,
    rejectedOrBadRows: 0,
    claimedTotal: null,
    closingClaimedTotal: null,
    failedOrIncomplete: false,
    emptyUnconfirmed: false,
    pageTotalFailed: false,
    pageTotalShortfall: false,
    ambiguousJoin: false,
    confirmedEmpty: false,
    confirmedEmptyClosing: false,
    sawLastPage: false,
    sawLastPageClosing: false,
    closingBlankOrUnreadable: false,
    truncated: false,
    reason: null,
  };

  records.push(created);

  return created;
}

export function setMaxTotal(
  part: MutableRecord<PartCompletenessRecord>,
  count: number | undefined,
): void {
  if (count === undefined) return;
  part.claimedTotal = part.claimedTotal === null ? count : Math.max(part.claimedTotal, count);
}

export function targetYards(
  explicit: string | undefined,
  pageYard: string | undefined,
  known: ReadonlySet<string>,
  all: readonly YardDefinition[],
): readonly string[] {
  if (explicit !== undefined && known.has(explicit)) return [explicit];

  if (pageYard !== undefined && known.has(pageYard)) return [pageYard];

  return all.map((y) => y.code);
}

const CLOSING_KEY_PREFIX = "closing::";
const EMPTY_PAGE_LIST: readonly PageRequest[] = [];

export function isClosingKey(key: string): boolean {
  return key.startsWith(CLOSING_KEY_PREFIX);
}

export function originPageKey(key: string): string {
  return key.startsWith(CLOSING_KEY_PREFIX) ? key.slice(CLOSING_KEY_PREFIX.length) : key;
}

function selectBookendPages(pages: readonly PageRequest[]): readonly PageRequest[] {
  const explicit = pages.filter(
    (page) => page.secondRead === "bookend" || page.secondRead === "required",
  );

  if (explicit.length > 0) return explicit;

  const eligible = pages.filter((page) => page.secondRead !== "skip");

  if (eligible.length <= 2) return eligible;

  const first = eligible[0];
  const last = eligible[eligible.length - 1];

  return first !== undefined && last !== undefined ? [first, last] : eligible;
}

export function selectClosingPagesForYards(input: {
  readonly pagination: PaginationStructure;
  readonly yards: readonly YardDefinition[];
  readonly closingCandidates: readonly PageRequest[];
  readonly partRecords: readonly PartCompletenessRecord[];
  readonly transportBlockedYards: readonly TransportBlockedYard[];
  readonly guardFailures: readonly YardGuardFailure[];
  readonly doneKeySet: ReadonlySet<string>;
}): readonly PageRequest[] {
  const blockedSet = new Set(input.transportBlockedYards.map((entry) => entry.yardCode));
  const guardFailedSet = new Set(input.guardFailures.map((entry) => entry.yardCode));
  const closingPages: PageRequest[] = [];
  const queuedClosingKeys = new Set<string>();

  for (const yard of input.yards) {
    if (blockedSet.has(yard.code) || guardFailedSet.has(yard.code)) continue;

    const yardPart = input.partRecords.find(
      (r) => r.yardCode === yard.code && r.partKey === YARD_PART_KEY,
    );

    const yardCandidates = input.closingCandidates.filter(
      (c) => c.yardCode === yard.code || c.yardCode === undefined,
    );

    const derived = SecondRead.deriveMode(input.pagination, {
      listingPageCount: yardPart?.listingPages ?? yardCandidates.length,
      observedCount: yardPart?.observedRows ?? 0,
      claimedTotal: yardPart?.claimedTotal ?? null,
      truncated: yardPart?.truncated ?? false,
    });

    const selected = SecondReadMode.$match(derived, {
      None: () => EMPTY_PAGE_LIST,
      FullYard: () => yardCandidates,
      Bookends: () => selectBookendPages(yardCandidates),
    });

    for (const candidate of selected) {
      const closingPage: PageRequest = {
        ...candidate,
        key: `${CLOSING_KEY_PREFIX}${candidate.key}`,
      };

      if (!input.doneKeySet.has(closingPage.key) && !queuedClosingKeys.has(closingPage.key)) {
        queuedClosingKeys.add(closingPage.key);
        closingPages.push(closingPage);
      }
    }
  }

  return closingPages;
}
