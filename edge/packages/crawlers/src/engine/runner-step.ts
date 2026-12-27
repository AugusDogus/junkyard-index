import { Effect, Result, Schema } from "effect";
import type { ResolvedEngineLimits } from "./limits.ts";
import { YARD_PART_KEY, type StagedVehicleEntry } from "./progress.ts";
import {
  CensusVehicle,
  PageBody,
  VehicleResult,
  type BadRowHint,
  type JsonValue,
  type PageRequest,
  type PriorRunSnapshot,
  type ReadOutcome,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import {
  getPart,
  isClosingKey,
  originPageKey,
  recordReceipt,
  recordRejection,
  resolveAllYards,
  setMaxTotal,
  targetYards,
  validCanonicalVin,
  type ChunkStepState,
  type RejectedVehicleDiagnostic,
} from "./runner-closing.ts";
import { SecondRead } from "./second-read.ts";
import {
  ChunkWallBudgetStreamError,
  EngineTransport,
  TransportFailure,
  computeDeferredCooldownMs,
  type ChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

export { resolveAllYards, type ChunkStepState, type RejectedVehicleDiagnostic };

export type PageStepDirective =
  | { readonly kind: "next" }
  | { readonly kind: "continue-chunk" }
  | { readonly kind: "defer"; readonly deferMs: number; readonly reason: string }
  | { readonly kind: "retry-later"; readonly retryAfterMs: number; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

export interface PageStepContext<TRow, TState extends JsonValue | undefined> {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly page: PageRequest;
  readonly state: ChunkStepState<TState>;
  readonly limits: ResolvedEngineLimits;
  readonly transports: TransportRegistry;
  readonly session: ChunkTransportSession;
  readonly priorRun?: PriorRunSnapshot | undefined;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly emitWarning: (warning: string) => void;
}

const isValidCensusVehicle = Schema.is(CensusVehicle);

function isolateFailedPage<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  yardReason: "transport-blocked" | "unreadable-opening",
  detail: string,
  unscopedMode: "hold-all" | "retry-later" | "failed",
  markDone = true,
): PageStepDirective {
  const { definition, state, page, limits } = ctx;

  const blockYard = (code: string) => {
    if (!state.transportBlockedYards.some((e) => e.yardCode === code)) {
      state.transportBlockedYards.push({ yardCode: code, reason: yardReason, detail });
    }
  };

  const finish = (): PageStepDirective => {
    if (markDone) {
      state.doneKeySet.add(page.key);
      state.pagesExecutedThisChunk += 1;
    }

    return { kind: "next" };
  };

  if (isClosingKey(page.key)) {
    state.closingFailedPageKeys.add(originPageKey(page.key));

    return finish();
  }

  if (page.yardCode !== undefined && page.slice !== undefined) {
    const sp = getPart(state.partRecords, page.yardCode, page.slice.key);
    sp.make ??= page.slice.make ?? null;
    sp.model ??= page.slice.model ?? null;
    setMaxTotal(sp, page.slice.advertisedCount);
    sp.failedOrIncomplete = true;
    sp.reason ??= detail;
    getPart(state.partRecords, page.yardCode, YARD_PART_KEY).pagesCompleted += 1;

    return finish();
  }

  if (page.yardCode !== undefined) {
    blockYard(page.yardCode);

    return finish();
  }

  if (unscopedMode === "hold-all") {
    const allYards = resolveAllYards(definition, state.discoveredYards);

    if (allYards.length > 0) {
      for (const y of allYards) blockYard(y.code);

      return finish();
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

function pauseOnWallBudget<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
): PageStepDirective {
  const { state, page, limits } = ctx;
  const attempts = (state.pageAttempts[page.key] ?? 0) + 1;
  state.pageAttempts[page.key] = attempts;

  if (attempts >= limits.maxAttemptsPerPage) {
    return isolateFailedPage(
      ctx,
      "transport-blocked",
      `Page "${page.key}" exhausted ${limits.maxAttemptsPerPage} chunk-budget attempts.`,
      "failed",
    );
  }

  state.waiting.unshift(page);

  return { kind: "continue-chunk" };
}

function processCars<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  outcome: ReadOutcome<TRow, TState>,
  allYards: readonly YardDefinition[],
  knownYards: ReadonlySet<string>,
  partKey: string,
  isSecondRead: boolean,
) {
  const { definition, state, page } = ctx;
  const basePageKey = originPageKey(page.key);
  const emittedYardCodes = new Set<string>();
  const pageVinsByYard = new Map<string, Set<string>>();

  const reject = (
    code: string,
    reason: string,
    vin: string | null,
    key?: string,
    hint?: BadRowHint,
  ) => {
    if (isSecondRead) {
      if (
        outcome.claimedTotal?.scope === "yard" &&
        page.yardCode !== undefined &&
        knownYards.has(page.yardCode)
      ) {
        getPart(state.partRecords, page.yardCode, YARD_PART_KEY).closingClaimedTotal =
          outcome.claimedTotal.count;
      }
    } else {
      const targets = targetYards(code, page.yardCode, knownYards, allYards);
      recordRejection(state, code, partKey, reason, vin, targets, key, hint);
    }
  };

  for (const obs of outcome.cars ?? []) {
    if (!isSecondRead) state.counts = { ...state.counts, raw: state.counts.raw + 1 };

    const yard = allYards.find((c) => c.code === obs.yardCode);

    if (yard === undefined) {
      reject(obs.yardCode, `Unknown yard code "${obs.yardCode}".`, null, obs.identityKey);
      continue;
    }

    const identityKey = obs.identityKey.trim();
    let res: VehicleResult;

    try {
      res = definition.toVehicle(obs.row, yard);
    } catch (cause) {
      res = VehicleResult.rejected(
        `toVehicle threw: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    VehicleResult.$match(res, {
      Accepted: ({ vehicle }) => {
        if (!isValidCensusVehicle(vehicle)) {
          reject(yard.code, "Invalid CensusVehicle schema.", null);

          return;
        }

        const canonicalVin = validCanonicalVin(vehicle.vin, vehicle.year);

        const err =
          identityKey.length === 0
            ? "Blank identityKey."
            : canonicalVin === null
              ? `Invalid or placeholder VIN "${vehicle.vin}".`
              : vehicle.locationCode !== yard.code
                ? `Vehicle locationCode "${vehicle.locationCode}" != "${yard.code}".`
                : null;

        if (err !== null || canonicalVin === null) {
          reject(yard.code, err ?? "Invalid VIN.", canonicalVin, identityKey, {
            stockNumber: vehicle.stockNumber ?? undefined,
            partialVin: vehicle.vin,
            year: vehicle.year,
            make: vehicle.make,
            model: vehicle.model,
          });

          return;
        }

        const normalized =
          vehicle.vin === canonicalVin ? vehicle : { ...vehicle, vin: canonicalVin };

        emittedYardCodes.add(yard.code);
        const pv = pageVinsByYard.get(yard.code) ?? new Set<string>();
        pv.add(canonicalVin);
        pageVinsByYard.set(yard.code, pv);

        const staged: StagedVehicleEntry = {
          identityKey,
          pageKey: basePageKey,
          partKey,
          vehicle: normalized,
        };

        if (isSecondRead) {
          state.stagedClosingVehicles.push(staged);

          return;
        }

        const seen = state.seenOpeningVinsByYard.get(yard.code) ?? new Set<string>();
        state.seenOpeningVinsByYard.set(yard.code, seen);
        const partMapKey = `${yard.code}::${partKey.toLowerCase()}`;
        const seenInPart = state.seenOpeningVinsByYardPart.get(partMapKey) ?? new Set<string>();
        state.seenOpeningVinsByYardPart.set(partMapKey, seenInPart);

        if (seen.has(canonicalVin)) {
          if (partKey !== YARD_PART_KEY && !seenInPart.has(canonicalVin)) {
            seenInPart.add(canonicalVin);
            const sp = getPart(state.partRecords, yard.code, partKey);
            sp.make ??= page.slice?.make ?? null;
            sp.model ??= page.slice?.model ?? null;
            sp.crossSliceObserved += 1;
            state.stagedObservedVins.push({
              vin: canonicalVin,
              yardCode: yard.code,
              identityKey,
              partKey,
              accepted: true,
              rejectionReason: null,
            });
          } else {
            state.counts = { ...state.counts, duplicates: state.counts.duplicates + 1 };
          }

          return;
        }

        seen.add(canonicalVin);
        seenInPart.add(canonicalVin);
        state.stagedOpeningVehicles.push(staged);
        state.stagedObservedVins.push({
          vin: canonicalVin,
          yardCode: yard.code,
          identityKey,
          partKey,
          accepted: true,
          rejectionReason: null,
        });
        state.counts = { ...state.counts, accepted: state.counts.accepted + 1 };
      },
      Rejected: ({ reason, vin, hint }) =>
        reject(yard.code, reason, vin ?? null, identityKey, hint),
    });
  }

  let totalUnique = 0;

  for (const set of pageVinsByYard.values()) totalUnique += set.size;

  return { emittedYardCodes, pageVinsByYard, totalUnique };
}

type FetchReadOutcome<TRow, TState extends JsonValue | undefined> =
  | { readonly ok: true; readonly body: PageBody; readonly outcome: ReadOutcome<TRow, TState> }
  | { readonly ok: false; readonly kind: "wall-budget" }
  | { readonly ok: false; readonly kind: "transport"; readonly failure: TransportFailure }
  | { readonly ok: false; readonly kind: "read-error"; readonly message: string };

function fetchAndReadOnce<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  isSecondRead: boolean,
  bypassCache?: boolean,
): Effect.Effect<FetchReadOutcome<TRow, TState>> {
  return Effect.gen(function* () {
    const fetched = yield* Effect.result(
      EngineTransport.executePage({
        site: ctx.definition.site,
        page: ctx.page,
        limits: ctx.limits,
        transports: ctx.transports,
        session: ctx.session,
        now: ctx.now,
        sleep: ctx.sleep,
        bypassCache,
      }),
    );

    if (Result.isFailure(fetched)) {
      return TransportFailure.$is("ChunkWallBudgetExceeded")(fetched.failure)
        ? { ok: false, kind: "wall-budget" }
        : { ok: false, kind: "transport", failure: fetched.failure };
    }

    const body = fetched.success;

    const read = yield* Effect.result(
      Effect.tryPromise({
        try: () =>
          Promise.resolve(
            ctx.definition.read(ctx.page, body, {
              state: ctx.state.sourceState,
              isSecondRead,
              priorRun: ctx.priorRun,
            }),
          ),
        catch: (cause) =>
          cause instanceof ChunkWallBudgetStreamError
            ? cause
            : cause instanceof Error
              ? cause.message
              : `Source read threw: ${String(cause)}`,
      }),
    );

    if (Result.isFailure(read)) {
      return read.failure instanceof ChunkWallBudgetStreamError
        ? { ok: false, kind: "wall-budget" }
        : { ok: false, kind: "read-error", message: read.failure };
    }

    return { ok: true, body, outcome: read.success };
  });
}

export function executeSinglePageStep<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
): Effect.Effect<PageStepDirective> {
  return Effect.gen(function* () {
    const { definition, page, state, limits, now } = ctx;
    const isSecondRead = isClosingKey(page.key);
    const partKey = page.slice?.key ?? YARD_PART_KEY;
    const first = yield* fetchAndReadOnce(ctx, isSecondRead);

    if (!first.ok) {
      if (first.kind === "wall-budget") return pauseOnWallBudget(ctx);

      if (first.kind === "read-error") {
        return isolateFailedPage(ctx, "unreadable-opening", first.message, "failed");
      }

      if (TransportFailure.$is("RateLimited")(first.failure)) {
        state.waiting.unshift(page);

        return {
          kind: "defer",
          deferMs: computeDeferredCooldownMs(first.failure.retryAfterMs, limits),
          reason: first.failure.detail,
        };
      }

      if (
        !isSecondRead &&
        TransportFailure.$is("TruncatedBody")(first.failure) &&
        page.yardCode !== undefined
      ) {
        getPart(state.partRecords, page.yardCode, YARD_PART_KEY).truncated = true;
      }

      return isolateFailedPage(ctx, "transport-blocked", first.failure.detail, "retry-later");
    }

    let pageBody = first.body;
    let outcome = first.outcome;

    const isCarPage =
      page.kind === "listing" || page.kind === "enrichment" || page.kind === "detail";

    const needsFresh = (body: PageBody, carCount: number) =>
      PageBody.isStaleOrOverAged(body.cache, limits.maxCacheAgeSeconds) ||
      (carCount === 0 && isCarPage && PageBody.isServedFromCache(body.cache));

    if (needsFresh(pageBody, outcome.cars?.length ?? 0)) {
      state.cachedEmptyRetries += 1;
      ctx.emitWarning(
        `Stale or cached-empty page for ${page.url} (cf=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}); retrying uncached.`,
      );

      const retry = yield* fetchAndReadOnce(ctx, isSecondRead, true);

      if (!retry.ok && retry.kind === "wall-budget") return pauseOnWallBudget(ctx);

      if (retry.ok && !needsFresh(retry.body, retry.outcome.cars?.length ?? 0)) {
        pageBody = retry.body;
        outcome = retry.outcome;
      } else {
        state.cachedEmptyPreserved += 1;

        const directive = isolateFailedPage(
          ctx,
          "unreadable-opening",
          `Stale or cached-empty page (cf=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}) cannot be stamped as today.`,
          "hold-all",
          false,
        );

        if (directive.kind === "next") {
          recordReceipt(state, page, pageBody, 0, outcome.claimedTotal?.count ?? null, now());
        }

        return directive;
      }
    }

    for (const yard of outcome.discoveredYards ?? []) {
      if (!state.discoveredYards.some((e) => e.code === yard.code))
        state.discoveredYards.push(yard);
    }

    const allYards = resolveAllYards(definition, state.discoveredYards);
    const knownYards = new Set(allYards.map((y) => y.code));

    if (outcome.yardGuardFailure !== undefined) {
      const gf = outcome.yardGuardFailure;

      for (const code of targetYards(gf.yardCode, undefined, knownYards, allYards)) {
        state.guardFailures.push({ ...gf, yardCode: code });
      }
    }

    const emittedCars = outcome.cars ?? [];

    if (outcome.unreadable !== undefined) {
      const u = outcome.unreadable;

      if (knownYards.has(u.yardCode)) {
        if (isSecondRead && emittedCars.length === 0) {
          state.closingFailedPageKeys.add(originPageKey(page.key));
        } else {
          const sp = getPart(state.partRecords, u.yardCode, u.sliceKey);
          sp.make ??= u.make ?? null;
          sp.model ??= u.model ?? null;
          setMaxTotal(sp, u.advertisedCount);
          sp.failedOrIncomplete = true;
          sp.reason ??= u.reason;
        }
      } else {
        for (const code of targetYards(undefined, page.yardCode, knownYards, allYards)) {
          const yp = getPart(state.partRecords, code, YARD_PART_KEY);
          yp.failedOrIncomplete = true;
          yp.reason ??= `Unreadable slice referenced unknown yardCode "${u.yardCode}".`;
        }
      }
    } else if (outcome.empty?.kind === "transient-empty") {
      const d = isolateFailedPage(
        ctx,
        "unreadable-opening",
        outcome.empty.reason,
        "hold-all",
        false,
      );

      if (d.kind !== "next") return d;
    } else if (outcome.empty?.kind === "confirmed-empty") {
      const emptyTargets = targetYards(undefined, page.yardCode, knownYards, allYards);

      for (const code of emptyTargets) {
        const yp = getPart(state.partRecords, code, YARD_PART_KEY);

        if (isSecondRead) {
          yp.confirmedEmptyClosing = true;
          yp.sawLastPageClosing = true;
        } else {
          yp.confirmedEmpty = true;
          yp.sawLastPage = true;
        }

        if (page.slice !== undefined) {
          const sp = getPart(state.partRecords, code, page.slice.key);
          sp.make ??= page.slice.make ?? null;
          sp.model ??= page.slice.model ?? null;

          if (isSecondRead) sp.sawLastPageClosing = true;
          else {
            sp.confirmedEmpty = true;
            sp.sawLastPage = true;
          }
        }
      }
    }

    const obs = processCars(ctx, outcome, allYards, knownYards, partKey, isSecondRead);

    for (const item of outcome.enrichmentDiscrepancies ?? []) {
      if (isSecondRead) state.closingEnrichmentDiscrepancies.push(item);
      else state.enrichmentDiscrepancies.push(item);

      const ambiguous =
        item.kind === "conflict" &&
        (item.stockNumber.trim().length === 0 ||
          /duplicate stock/iu.test(item.detail) ||
          !knownYards.has(item.yardCode));

      if (ambiguous) {
        for (const code of targetYards(item.yardCode, page.yardCode, knownYards, allYards)) {
          getPart(state.partRecords, code, partKey).ambiguousJoin = true;
        }
      }
    }

    if (isSecondRead) {
      const closingTargets = targetYards(undefined, page.yardCode, knownYards, allYards);

      if (outcome.claimedTotal?.scope === "yard") {
        if (page.yardCode !== undefined && knownYards.has(page.yardCode)) {
          getPart(state.partRecords, page.yardCode, YARD_PART_KEY).closingClaimedTotal =
            outcome.claimedTotal.count;
        } else if (page.yardCode === undefined) {
          if (allYards.length === 1 && allYards[0] !== undefined) {
            getPart(state.partRecords, allYards[0].code, YARD_PART_KEY).closingClaimedTotal =
              outcome.claimedTotal.count;
          } else if (allYards.length > 1) {
            state.closingSourceClaimedTotal =
              state.closingSourceClaimedTotal === null
                ? outcome.claimedTotal.count
                : Math.max(state.closingSourceClaimedTotal, outcome.claimedTotal.count);
          }
        }
      }

      const closingBlank =
        isCarPage &&
        emittedCars.length === 0 &&
        outcome.empty?.kind !== "confirmed-empty" &&
        outcome.unreadable === undefined;

      if (closingBlank || outcome.unreadable !== undefined) {
        if (closingBlank) state.closingFailedPageKeys.add(originPageKey(page.key));

        for (const code of closingTargets) {
          getPart(state.partRecords, code, YARD_PART_KEY).closingBlankOrUnreadable = true;

          if (page.slice !== undefined) {
            getPart(state.partRecords, code, page.slice.key).closingBlankOrUnreadable = true;
          }
        }
      }

      if (outcome.isLastPage === true) {
        for (const code of closingTargets) {
          getPart(state.partRecords, code, YARD_PART_KEY).sawLastPageClosing = true;

          if (page.slice !== undefined) {
            getPart(state.partRecords, code, page.slice.key).sawLastPageClosing = true;
          }
        }
      }
    } else {
      for (const rej of outcome.rejected ?? []) {
        state.counts = { ...state.counts, raw: state.counts.raw + 1 };
        recordRejection(
          state,
          rej.yardCode,
          partKey,
          rej.detail ?? rej.reason,
          rej.vin,
          targetYards(rej.yardCode, page.yardCode, knownYards, allYards),
          undefined,
          rej.hint,
        );
      }

      for (const [code, count] of Object.entries(outcome.yardClaimedTotals ?? {})) {
        if (knownYards.has(code))
          setMaxTotal(getPart(state.partRecords, code, YARD_PART_KEY), count);
      }

      if (outcome.claimedTotal?.scope === "yard" && page.yardCode === undefined) {
        if (allYards.length === 1 && allYards[0] !== undefined) {
          setMaxTotal(
            getPart(state.partRecords, allYards[0].code, YARD_PART_KEY),
            outcome.claimedTotal.count,
          );
        } else {
          state.sourceClaimedTotal =
            state.sourceClaimedTotal === null
              ? outcome.claimedTotal.count
              : Math.max(state.sourceClaimedTotal, outcome.claimedTotal.count);
        }
      }

      const touched = new Set<string>(obs.emittedYardCodes);

      if (page.yardCode !== undefined && knownYards.has(page.yardCode)) touched.add(page.yardCode);
      else if (page.yardCode === undefined && isCarPage) {
        for (const y of allYards) touched.add(y.code);
      }

      const isClosingEligible =
        page.kind === "listing" ||
        ((page.kind === "enrichment" || page.kind === "detail") &&
          (obs.emittedYardCodes.size > 0 || page.yardCode === undefined));

      if (
        isClosingEligible &&
        page.yardCode === undefined &&
        !state.closingCandidates.some((e) => e.key === page.key && e.yardCode === undefined)
      ) {
        state.closingCandidates.push(page);
      }

      const wholePageMismatch =
        outcome.claimedTotal?.scope === "page" &&
        page.yardCode === undefined &&
        SecondRead.claimedTotalDisagreement(obs.totalUnique, outcome.claimedTotal.count) !== null;

      const wholePageShortfall =
        outcome.claimedTotal?.scope === "page" &&
        page.yardCode === undefined &&
        obs.totalUnique !== outcome.claimedTotal.count;

      for (const yardCode of touched) {
        if (
          isClosingEligible &&
          page.yardCode !== undefined &&
          !state.closingCandidates.some((e) => e.key === page.key && e.yardCode === yardCode)
        ) {
          state.closingCandidates.push({ ...page, yardCode });
        }

        const yardUnique = obs.pageVinsByYard.get(yardCode)?.size ?? 0;

        const pageMismatch =
          wholePageMismatch ||
          (outcome.claimedTotal?.scope === "page" &&
            page.yardCode !== undefined &&
            SecondRead.claimedTotalDisagreement(yardUnique, outcome.claimedTotal.count) !== null);

        const pageShortfall =
          wholePageShortfall ||
          (outcome.claimedTotal?.scope === "page" &&
            page.yardCode !== undefined &&
            yardUnique !== outcome.claimedTotal.count);

        const emptyUnconfirmed =
          isCarPage &&
          (page.yardCode === undefined
            ? emittedCars.length === 0
            : emittedCars.filter((car) => car.yardCode === yardCode).length === 0) &&
          outcome.empty?.kind !== "confirmed-empty" &&
          outcome.unreadable === undefined;

        const hasNextForYard = (outcome.next ?? []).some(
          (n) => n.yardCode === undefined || n.yardCode === yardCode,
        );

        const yp = getPart(state.partRecords, yardCode, YARD_PART_KEY);
        yp.pagesCompleted += 1;
        yp.listingPages += isClosingEligible ? 1 : 0;
        yp.observedRows += yardUnique;

        if (outcome.claimedTotal?.scope === "yard" && page.yardCode !== undefined) {
          setMaxTotal(yp, outcome.claimedTotal.count);
        }

        yp.pageTotalFailed ||= pageMismatch;
        yp.pageTotalShortfall ||= pageShortfall;

        if (hasNextForYard) yp.sawLastPage = false;
        else if (outcome.isLastPage === true) yp.sawLastPage = true;

        if (page.slice === undefined) yp.emptyUnconfirmed ||= emptyUnconfirmed;

        if (page.slice !== undefined || outcome.claimedTotal?.scope === "slice") {
          const sp = getPart(state.partRecords, yardCode, page.slice?.key ?? page.key);
          sp.make ??= page.slice?.make ?? null;
          sp.model ??= page.slice?.model ?? null;
          sp.pagesCompleted += 1;
          sp.observedRows += yardUnique;
          setMaxTotal(
            sp,
            outcome.claimedTotal?.scope === "slice"
              ? outcome.claimedTotal.count
              : page.slice?.advertisedCount,
          );
          sp.pageTotalFailed ||= pageMismatch;
          sp.pageTotalShortfall ||= pageShortfall;

          const hasNextForSlice = (outcome.next ?? []).some(
            (n) =>
              (n.yardCode === undefined || n.yardCode === yardCode) &&
              (n.slice?.key ?? n.key) === sp.partKey,
          );

          if (hasNextForSlice) sp.sawLastPage = false;
          else if (outcome.isLastPage === true) sp.sawLastPage = true;
          sp.emptyUnconfirmed ||= emptyUnconfirmed;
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
