import { createHash } from "node:crypto";
import { Effect, Result, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import type { ResolvedEngineLimits } from "./limits.ts";
import type {
  CompletedPageReceipt,
  EngineCounts,
  ObservedVinEntry,
  ObservedVinPartRef,
  ReceiptPartRef,
  SliceObservation,
  StagedVehicleEntry,
  TransportBlockedYard,
  VehiclePartRef,
  YardProgressStats,
} from "./progress.ts";
import {
  CensusVehicle,
  PageBody,
  VehicleResult,
  type JsonValue,
  type PageRequest,
  type RawRowObservation,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type UnreadableSlice,
  type YardDefinition,
  type YardGuardFailure,
} from "./public.ts";
import { isClosingKey, originPageKey } from "./runner-closing.ts";
import { SecondRead } from "./second-read.ts";
import {
  EngineTransport,
  TransportFailure,
  computeDeferredCooldownMs,
  type ChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

export interface RejectedVehicleDiagnostic {
  readonly yardCode: string;
  readonly reason: string;
  readonly vin: string | null;
}

export interface ChunkStepState<TState extends JsonValue | undefined> {
  readonly waiting: PageRequest[];
  readonly doneKeySet: Set<string>;
  readonly closingCandidates: PageRequest[];
  readonly closingFailedPageKeys: Set<string>;
  readonly yardStats: YardProgressStats[];
  readonly sliceObservations: SliceObservation[];
  readonly unreadableSlices: UnreadableSlice[];
  readonly enrichmentDiscrepancies: RosterEnrichmentDiscrepancy[];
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
  readonly rejectedDetails: RejectedVehicleDiagnostic[];
  counts: EngineCounts;
  sourceState: TState;
  cachedEmptyRetries: number;
  cachedEmptyPreserved: number;
  pagesExecutedThisChunk: number;
}

export type PageStepDirective =
  | { readonly kind: "next" }
  | { readonly kind: "continue-chunk" }
  | { readonly kind: "defer"; readonly deferMs: number; readonly reason: string }
  | { readonly kind: "retry-later"; readonly retryAfterMs: number; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

const isValidCensusVehicle = Schema.is(CensusVehicle);

export function validCanonicalVin(vin: string, year: number): string | null {
  const canonical = inventoryVin(vin, String(year));

  return canonical === null || /^(.)\1+$/u.test(canonical) ? null : canonical;
}

export function resolveAllYards<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  discoveredYards: readonly YardDefinition[],
): readonly YardDefinition[] {
  return definition.yards.kind === "static" ? definition.yards.yards : discoveredYards;
}

function upsertBy<T>(
  list: T[],
  match: (item: T) => boolean,
  create: () => T,
  merge: (prev: T) => T,
): void {
  const idx = list.findIndex(match);

  if (idx === -1) {
    list.push(create());

    return;
  }

  const prev = list[idx];

  if (prev !== undefined) list[idx] = merge(prev);
}

function upsertYardStats(
  stats: YardProgressStats[],
  yardCode: string,
  delta: Partial<Omit<YardProgressStats, "yardCode" | "claimedTotal" | "claimedTotalError">> & {
    readonly claimedTotal?: number | undefined;
    readonly claimedTotalError?: string | undefined;
  },
): void {
  const idx = stats.findIndex((e) => e.yardCode === yardCode);

  const base: YardProgressStats = stats[idx] ?? {
    yardCode,
    pagesCompleted: 0,
    listingPages: 0,
    observedRows: 0,
    rejectedCount: 0,
    duplicateCount: 0,
    claimedTotal: null,
    claimedTotalError: null,
    truncated: false,
    confirmedEmpty: false,
    confirmedEmptyClosing: false,
  };

  const next: YardProgressStats = {
    yardCode,
    pagesCompleted: base.pagesCompleted + (delta.pagesCompleted ?? 0),
    listingPages: base.listingPages + (delta.listingPages ?? 0),
    observedRows: base.observedRows + (delta.observedRows ?? 0),
    rejectedCount: base.rejectedCount + (delta.rejectedCount ?? 0),
    duplicateCount: base.duplicateCount + (delta.duplicateCount ?? 0),
    claimedTotal: delta.claimedTotal ?? base.claimedTotal,
    claimedTotalError: base.claimedTotalError ?? delta.claimedTotalError ?? null,
    truncated: base.truncated || delta.truncated === true,
    confirmedEmpty: base.confirmedEmpty || delta.confirmedEmpty === true,
    confirmedEmptyClosing: base.confirmedEmptyClosing || delta.confirmedEmptyClosing === true,
  };

  if (idx === -1) stats.push(next);
  else stats[idx] = next;
}

function addUnreadableSlice(slices: UnreadableSlice[], incoming: UnreadableSlice): void {
  upsertBy(
    slices,
    (e) =>
      e.yardCode.toLowerCase() === incoming.yardCode.toLowerCase() &&
      e.sliceKey.toLowerCase() === incoming.sliceKey.toLowerCase(),
    () => incoming,
    (prev) => ({
      yardCode: prev.yardCode,
      sliceKey: prev.sliceKey,
      make: prev.make ?? incoming.make,
      model: prev.model ?? incoming.model,
      reason: prev.reason,
      advertisedCount:
        prev.advertisedCount !== undefined && incoming.advertisedCount !== undefined
          ? Math.max(prev.advertisedCount, incoming.advertisedCount)
          : (incoming.advertisedCount ?? prev.advertisedCount),
    }),
  );
}

function markYardBlocked(
  blocked: TransportBlockedYard[],
  yardCode: string,
  reason: "transport-blocked" | "unreadable-opening",
  detail: string,
): void {
  if (!blocked.some((entry) => entry.yardCode === yardCode)) {
    blocked.push({ yardCode, reason, detail });
  }
}

function isolateFailedPage<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  state: ChunkStepState<TState>,
  page: PageRequest,
  yardReason: "transport-blocked" | "unreadable-opening",
  detail: string,
  unscopedMode: "hold-all" | "retry-later" | "failed",
  limits: ResolvedEngineLimits,
  markDone = true,
): PageStepDirective {
  const finishPage = (): PageStepDirective => {
    if (markDone) {
      state.doneKeySet.add(page.key);
      state.pagesExecutedThisChunk += 1;
    }

    return { kind: "next" };
  };

  if (isClosingKey(page.key)) {
    state.closingFailedPageKeys.add(originPageKey(page.key));

    return finishPage();
  }

  if (page.yardCode !== undefined && page.slice !== undefined) {
    addUnreadableSlice(state.unreadableSlices, {
      yardCode: page.yardCode,
      sliceKey: page.slice.key,
      make: page.slice.make,
      model: page.slice.model,
      reason: detail,
      advertisedCount: page.slice.advertisedCount,
    });
    upsertYardStats(state.yardStats, page.yardCode, { pagesCompleted: 1 });

    return finishPage();
  }

  if (page.yardCode !== undefined) {
    markYardBlocked(state.transportBlockedYards, page.yardCode, yardReason, detail);

    return finishPage();
  }

  if (unscopedMode === "hold-all") {
    const allYards = resolveAllYards(definition, state.discoveredYards);

    if (allYards.length > 0) {
      for (const yard of allYards) {
        markYardBlocked(state.transportBlockedYards, yard.code, yardReason, detail);
      }

      return { kind: "next" };
    }
  }

  state.waiting.unshift(page);

  return unscopedMode === "failed"
    ? { kind: "failed", reason: detail }
    : {
        kind: "retry-later",
        retryAfterMs: computeDeferredCooldownMs(null, limits),
        reason: detail,
      };
}

function recordRejection<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  yardCode: string,
  reason: string,
  vin: string | null,
  identityKey?: string,
): void {
  state.counts = { ...state.counts, rejected: state.counts.rejected + 1 };
  state.rejectedDetails.push({ yardCode, reason, vin });
  upsertYardStats(state.yardStats, yardCode, { rejectedCount: 1 });

  if (vin !== null && vin.trim().length > 0) {
    state.stagedObservedVins.push({
      vin: vin.trim().toUpperCase(),
      yardCode,
      identityKey: identityKey !== undefined && identityKey.trim().length > 0 ? identityKey : "",
      accepted: false,
      rejectionReason: reason,
    });
  }
}

function safeToVehicle<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  row: TRow,
  yard: YardDefinition,
): VehicleResult {
  try {
    return definition.toVehicle(row, yard);
  } catch (cause) {
    return VehicleResult.rejected(
      `toVehicle threw: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

function recordReceipt<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  page: PageRequest,
  body: PageBody,
  rowCount: number,
  claimedTotal: number | null,
  completedAt: number,
): void {
  const reqHash = createHash("sha256")
    .update(
      JSON.stringify({
        key: page.key,
        method: page.method ?? "GET",
        url: page.url,
        body: page.body ?? null,
      }),
    )
    .digest("hex");

  state.stagedReceipts.push({
    key: page.key,
    kind: page.kind,
    yardCode: page.yardCode ?? null,
    sliceKey: page.slice?.key ?? null,
    requestSha256: reqHash,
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

function processCarObservations<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  state: ChunkStepState<TState>,
  emittedCars: readonly RawRowObservation<TRow>[],
  allYards: readonly YardDefinition[],
  basePageKey: string,
  isSecondRead: boolean,
): ReadonlySet<string> {
  const emittedYardCodes = new Set<string>();

  const reject = (yardCode: string, reason: string, vin: string | null, key?: string) => {
    if (!isSecondRead) recordRejection(state, yardCode, reason, vin, key);
  };

  for (const obs of emittedCars) {
    if (!isSecondRead) state.counts = { ...state.counts, raw: state.counts.raw + 1 };

    const yard = allYards.find((candidate) => candidate.code === obs.yardCode);

    if (yard === undefined) {
      reject(obs.yardCode, `Unknown yard code "${obs.yardCode}".`, null);
      continue;
    }

    const identityKey = obs.identityKey.trim();

    VehicleResult.$match(safeToVehicle(definition, obs.row, yard), {
      Accepted: ({ vehicle }) => {
        if (!isValidCensusVehicle(vehicle)) {
          reject(yard.code, "Invalid CensusVehicle schema.", null);

          return;
        }

        const canonicalVin = validCanonicalVin(vehicle.vin, vehicle.year);

        const rejectionMsg =
          identityKey.length === 0
            ? "Blank identityKey."
            : canonicalVin === null
              ? `Invalid or placeholder VIN "${vehicle.vin}".`
              : vehicle.locationCode !== yard.code
                ? `Vehicle locationCode "${vehicle.locationCode}" != "${yard.code}".`
                : null;

        if (rejectionMsg !== null || canonicalVin === null) {
          reject(yard.code, rejectionMsg ?? "Invalid VIN.", canonicalVin, identityKey);

          return;
        }

        emittedYardCodes.add(yard.code);

        if (isSecondRead) {
          state.stagedClosingVehicles.push({ identityKey, pageKey: basePageKey, vehicle });

          return;
        }

        let yardVins = state.seenOpeningVinsByYard.get(yard.code);

        if (yardVins === undefined) {
          yardVins = new Set<string>();
          state.seenOpeningVinsByYard.set(yard.code, yardVins);
        }

        if (yardVins.has(canonicalVin)) {
          state.counts = { ...state.counts, duplicates: state.counts.duplicates + 1 };
          upsertYardStats(state.yardStats, yard.code, { duplicateCount: 1 });

          return;
        }

        yardVins.add(canonicalVin);
        state.stagedOpeningVehicles.push({ identityKey, pageKey: basePageKey, vehicle });
        state.stagedObservedVins.push({
          vin: canonicalVin,
          yardCode: yard.code,
          identityKey,
          accepted: true,
          rejectionReason: null,
        });
        state.counts = { ...state.counts, accepted: state.counts.accepted + 1 };
      },
      Rejected: ({ reason, vin }) => {
        reject(yard.code, reason, vin ?? null, identityKey);
      },
    });
  }

  return emittedYardCodes;
}

export function executeSinglePageStep<TRow, TState extends JsonValue | undefined>(input: {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly page: PageRequest;
  readonly state: ChunkStepState<TState>;
  readonly limits: ResolvedEngineLimits;
  readonly transports: TransportRegistry;
  readonly session: ChunkTransportSession;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly emitWarning: (warning: string) => void;
}): Effect.Effect<PageStepDirective> {
  return Effect.gen(function* () {
    const { definition, page, state, limits, transports, session, now, sleep, emitWarning } = input;
    const isSecondRead = isClosingKey(page.key);

    const fetchPage = (bypassCache?: boolean) =>
      Effect.result(
        EngineTransport.executePage({
          site: definition.site,
          page,
          limits,
          transports,
          session,
          now,
          sleep,
          bypassCache,
        }),
      );

    const fetchResult = yield* fetchPage();

    if (Result.isFailure(fetchResult)) {
      const failure = fetchResult.failure;

      if (TransportFailure.$is("ChunkWallBudgetExceeded")(failure)) {
        state.waiting.unshift(page);

        return { kind: "continue-chunk" };
      }

      if (TransportFailure.$is("RateLimited")(failure)) {
        state.waiting.unshift(page);

        return {
          kind: "defer",
          deferMs: computeDeferredCooldownMs(failure.retryAfterMs, limits),
          reason: failure.detail,
        };
      }

      if (
        !isSecondRead &&
        TransportFailure.$is("TruncatedBody")(failure) &&
        page.yardCode !== undefined
      ) {
        upsertYardStats(state.yardStats, page.yardCode, { truncated: true });
      }

      return isolateFailedPage(
        definition,
        state,
        page,
        "transport-blocked",
        failure.detail,
        "retry-later",
        limits,
      );
    }

    let pageBody = fetchResult.success;

    const readPage = (body: PageBody) =>
      Effect.tryPromise({
        try: () =>
          Promise.resolve(definition.read(page, body, { state: state.sourceState, isSecondRead })),
        catch: (cause) =>
          cause instanceof Error ? cause.message : `Source read threw: ${String(cause)}`,
      });

    const readResult = yield* Effect.result(readPage(pageBody));

    if (Result.isFailure(readResult)) {
      return isolateFailedPage(
        definition,
        state,
        page,
        "unreadable-opening",
        readResult.failure,
        "failed",
        limits,
      );
    }

    let outcome = readResult.success;

    const isCarPage =
      page.kind === "listing" || page.kind === "enrichment" || page.kind === "detail";

    const needsUncachedRetry = (body: PageBody, carCount: number) =>
      PageBody.isStaleOrOverAged(body.cache, limits.maxCacheAgeSeconds) ||
      (carCount === 0 && isCarPage && PageBody.isServedFromCache(body.cache));

    if (needsUncachedRetry(pageBody, outcome.cars?.length ?? 0)) {
      state.cachedEmptyRetries += 1;
      emitWarning(
        `Stale or cached-empty page for ${page.url} (cf=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}); retrying uncached.`,
      );

      const uncached = yield* fetchPage(true);
      let resolvedFresh = false;

      if (Result.isSuccess(uncached)) {
        const freshRead = yield* Effect.result(readPage(uncached.success));

        if (
          Result.isSuccess(freshRead) &&
          !needsUncachedRetry(uncached.success, freshRead.success.cars?.length ?? 0)
        ) {
          pageBody = uncached.success;
          outcome = freshRead.success;
          resolvedFresh = true;
        }
      }

      if (!resolvedFresh) {
        state.cachedEmptyPreserved += 1;
        recordReceipt(state, page, pageBody, 0, outcome.claimedTotal?.count ?? null, now());

        return isolateFailedPage(
          definition,
          state,
          page,
          "unreadable-opening",
          `Stale or cached-empty page (cf=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}) cannot be stamped as today.`,
          "hold-all",
          limits,
          false,
        );
      }
    }

    for (const yard of outcome.discoveredYards ?? []) {
      if (!state.discoveredYards.some((existing) => existing.code === yard.code)) {
        state.discoveredYards.push(yard);
      }
    }

    if (outcome.yardGuardFailure !== undefined) state.guardFailures.push(outcome.yardGuardFailure);

    if (outcome.unreadable !== undefined) {
      if (isSecondRead) state.closingFailedPageKeys.add(originPageKey(page.key));
      else addUnreadableSlice(state.unreadableSlices, outcome.unreadable);
    } else if (outcome.empty?.kind === "transient-empty") {
      const directive = isolateFailedPage(
        definition,
        state,
        page,
        "unreadable-opening",
        outcome.empty.reason,
        "hold-all",
        limits,
        false,
      );

      if (directive.kind !== "next") return directive;
    } else if (outcome.empty?.kind === "confirmed-empty" && page.yardCode !== undefined) {
      upsertYardStats(
        state.yardStats,
        page.yardCode,
        isSecondRead ? { confirmedEmptyClosing: true } : { confirmedEmpty: true },
      );
    }

    const emittedCars = outcome.cars ?? [];

    const emittedYardCodes = processCarObservations(
      definition,
      state,
      emittedCars,
      resolveAllYards(definition, state.discoveredYards),
      originPageKey(page.key),
      isSecondRead,
    );

    if (!isSecondRead) {
      for (const item of outcome.enrichmentDiscrepancies ?? []) {
        state.enrichmentDiscrepancies.push(item);
      }

      for (const rej of outcome.rejected ?? []) {
        state.counts = { ...state.counts, raw: state.counts.raw + 1 };
        recordRejection(state, rej.yardCode, rej.detail ?? rej.reason, rej.vin);
      }

      const touchedYards = new Set<string>(emittedYardCodes);

      if (page.yardCode !== undefined) touchedYards.add(page.yardCode);

      const isClosingEligible =
        page.kind === "listing" ||
        ((page.kind === "enrichment" || page.kind === "detail") && emittedYardCodes.size > 0);

      for (const yardCode of touchedYards) {
        if (
          isClosingEligible &&
          !state.closingCandidates.some((e) => e.key === page.key && e.yardCode === yardCode)
        ) {
          state.closingCandidates.push({ ...page, yardCode });
        }

        const yardObserved = emittedCars.filter((obs) => obs.yardCode === yardCode).length;

        const yardRawCount =
          yardObserved + (outcome.rejected?.filter((rej) => rej.yardCode === yardCode).length ?? 0);

        const pageClaimErr =
          outcome.claimedTotal?.scope === "page"
            ? SecondRead.claimedTotalDisagreement(yardRawCount, outcome.claimedTotal.count)
            : null;

        upsertYardStats(state.yardStats, yardCode, {
          pagesCompleted: 1,
          listingPages: isClosingEligible ? 1 : 0,
          observedRows: yardObserved,
          claimedTotal:
            outcome.claimedTotal?.scope === "yard" ? outcome.claimedTotal.count : undefined,
          claimedTotalError:
            pageClaimErr !== null ? `page "${page.key}": ${pageClaimErr}` : undefined,
        });

        if (outcome.claimedTotal?.scope === "slice" || page.slice !== undefined) {
          const sliceKey = page.slice?.key ?? page.key;

          const sliceClaimed =
            outcome.claimedTotal?.scope === "slice" ? outcome.claimedTotal.count : null;

          upsertBy(
            state.sliceObservations,
            (e) =>
              e.yardCode.toLowerCase() === yardCode.toLowerCase() &&
              e.sliceKey.toLowerCase() === sliceKey.toLowerCase(),
            () => ({ yardCode, sliceKey, rawRows: yardRawCount, claimedTotal: sliceClaimed }),
            (prev) => ({
              yardCode: prev.yardCode,
              sliceKey: prev.sliceKey,
              rawRows: prev.rawRows + yardRawCount,
              claimedTotal: sliceClaimed ?? prev.claimedTotal,
            }),
          );
        }
      }

      for (const nextReq of outcome.next ?? []) {
        if (
          !state.doneKeySet.has(nextReq.key) &&
          !state.waiting.some((e) => e.key === nextReq.key)
        ) {
          state.waiting.push(nextReq);
        }
      }
    }

    if (outcome.state !== undefined) state.sourceState = outcome.state;

    recordReceipt(
      state,
      page,
      pageBody,
      emittedCars.length,
      outcome.claimedTotal?.count ?? null,
      now(),
    );

    return { kind: "next" };
  });
}
