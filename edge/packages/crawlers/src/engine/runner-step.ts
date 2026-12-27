import { createHash } from "node:crypto";
import { Effect, Result, Schema } from "effect";
import type { ResolvedEngineLimits } from "./limits.ts";
import type {
  CompletedPageReceipt,
  EngineCounts,
  ObservedVinEntry,
  StagedVehicleEntry,
  TransportBlockedYard,
  YardProgressStats,
} from "./progress.ts";
import {
  CensusVehicle,
  PageBody,
  VehicleResult,
  type JsonValue,
  type PageRequest,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type UnreadableSlice,
  type YardDefinition,
  type YardGuardFailure,
} from "./public.ts";
import { isClosingKey, originPageKey } from "./runner-closing.ts";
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
  readonly yardStats: YardProgressStats[];
  readonly unreadableSlices: UnreadableSlice[];
  readonly enrichmentDiscrepancies: RosterEnrichmentDiscrepancy[];
  readonly guardFailures: YardGuardFailure[];
  readonly transportBlockedYards: TransportBlockedYard[];
  readonly discoveredYards: YardDefinition[];
  readonly stagedOpeningVehicles: StagedVehicleEntry[];
  readonly stagedClosingVehicles: StagedVehicleEntry[];
  readonly stagedObservedVins: ObservedVinEntry[];
  readonly stagedReceipts: CompletedPageReceipt[];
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

function requestSha256(page: PageRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        key: page.key,
        method: page.method ?? "GET",
        url: page.url,
        body: page.body ?? null,
      }),
    )
    .digest("hex");
}

export function resolveAllYards<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  discoveredYards: readonly YardDefinition[],
): readonly YardDefinition[] {
  return definition.yards.kind === "static" ? definition.yards.yards : discoveredYards;
}

function upsertYardStats(
  stats: YardProgressStats[],
  yardCode: string,
  delta: {
    readonly listingPages?: number | undefined;
    readonly observedRows?: number | undefined;
    readonly claimedTotal?: number | undefined;
    readonly truncated?: boolean | undefined;
  },
): void {
  const idx = stats.findIndex((entry) => entry.yardCode === yardCode);

  if (idx === -1) {
    stats.push({
      yardCode,
      listingPages: delta.listingPages ?? 0,
      observedRows: delta.observedRows ?? 0,
      claimedTotal: delta.claimedTotal ?? null,
      truncated: delta.truncated === true,
    });

    return;
  }

  const existing = stats[idx];

  if (existing === undefined) return;

  stats[idx] = {
    yardCode,
    listingPages: existing.listingPages + (delta.listingPages ?? 0),
    observedRows: existing.observedRows + (delta.observedRows ?? 0),
    claimedTotal: delta.claimedTotal ?? existing.claimedTotal,
    truncated: existing.truncated || delta.truncated === true,
  };
}

function markYardBlocked(
  transportBlockedYards: TransportBlockedYard[],
  yardCode: string,
  reason: "transport-blocked" | "unreadable-opening",
  detail: string,
): void {
  if (!transportBlockedYards.some((entry) => entry.yardCode === yardCode)) {
    transportBlockedYards.push({ yardCode, reason, detail });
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
  if (page.yardCode !== undefined && page.slice !== undefined) {
    state.unreadableSlices.push({
      yardCode: page.yardCode,
      sliceKey: page.slice.key,
      make: page.slice.make,
      model: page.slice.model,
      reason: detail,
      advertisedCount: page.slice.advertisedCount,
    });

    if (markDone) {
      state.doneKeySet.add(page.key);
      state.pagesExecutedThisChunk += 1;
    }

    return { kind: "next" };
  }

  if (page.yardCode !== undefined) {
    markYardBlocked(state.transportBlockedYards, page.yardCode, yardReason, detail);

    if (markDone) {
      state.doneKeySet.add(page.key);
      state.pagesExecutedThisChunk += 1;
    }

    return { kind: "next" };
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

  // Always put unscoped failed page back onto `waiting` so resume never skips it (#7).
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

  if (vin !== null && vin.trim().length > 0) {
    const normalizedVin = vin.trim().toUpperCase();
    state.stagedObservedVins.push({
      vin: normalizedVin,
      yardCode,
      identityKey: identityKey ?? normalizedVin,
      accepted: false,
      rejectionReason: reason,
    });
  }
}

function formatTransportFailure(failure: TransportFailure): string {
  return TransportFailure.$match(failure, {
    Refusal: ({ detail }) => detail,
    HttpError: ({ detail }) => detail,
    UnexpectedRedirect: ({ detail }) => detail,
    UnexpectedContentType: ({ detail }) => detail,
    Timeout: ({ detail }) => detail,
    ServerError: ({ detail }) => detail,
    TruncatedBody: ({ detail }) => detail,
    NetworkError: ({ detail }) => detail,
    AdapterMissing: ({ kind, url }) => `No TransportAdapter registered for "${kind}" (${url}).`,
    RateLimited: ({ detail }) => detail,
    ChunkWallBudgetExceeded: ({ url }) => `Chunk wall budget exceeded for ${url}.`,
  });
}

function recordReceipt<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  page: PageRequest,
  body: PageBody,
  rowCount: number,
  claimedTotal: number | null,
  completedAt: number,
): void {
  state.stagedReceipts.push({
    key: page.key,
    kind: page.kind,
    yardCode: page.yardCode ?? null,
    sliceKey: page.slice?.key ?? null,
    requestSha256: requestSha256(page),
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

    const fetchResult = yield* Effect.result(
      EngineTransport.executePage({
        site: definition.site,
        page,
        limits,
        transports,
        session,
        now,
        sleep,
      }),
    );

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

      if (TransportFailure.$is("TruncatedBody")(failure) && page.yardCode !== undefined) {
        upsertYardStats(state.yardStats, page.yardCode, { truncated: true });
      }

      return isolateFailedPage(
        definition,
        state,
        page,
        "transport-blocked",
        formatTransportFailure(failure),
        "retry-later",
        limits,
      );
    }

    let pageBody = fetchResult.success;
    const isSecondRead = isClosingKey(page.key) || page.kind === "closing-check";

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
      page.kind === "listing" ||
      page.kind === "enrichment" ||
      page.kind === "detail" ||
      page.kind === "closing-check";

    if (
      (outcome.cars?.length ?? 0) === 0 &&
      isCarPage &&
      PageBody.isServedFromCache(pageBody.cache)
    ) {
      state.cachedEmptyRetries += 1;
      emitWarning(
        `Cached empty page detected for ${page.url} (cf-cache-status=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}); retrying uncached.`,
      );

      const uncached = yield* Effect.result(
        EngineTransport.executePage({
          site: definition.site,
          page,
          limits,
          transports,
          session,
          now,
          sleep,
          bypassCache: true,
        }),
      );

      let resolvedFresh = false;

      if (Result.isSuccess(uncached)) {
        const freshRead = yield* Effect.result(readPage(uncached.success));

        if (
          Result.isSuccess(freshRead) &&
          ((freshRead.success.cars?.length ?? 0) > 0 ||
            !PageBody.isServedFromCache(uncached.success.cache))
        ) {
          pageBody = uncached.success;
          outcome = freshRead.success;
          resolvedFresh = true;
        }
      }

      if (!resolvedFresh) {
        state.cachedEmptyPreserved += 1;

        const cacheReason = `Empty page served from cache (cf-cache-status=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)}) is never proof that cars are gone.`;

        recordReceipt(state, page, pageBody, 0, outcome.claimedTotal?.count ?? null, now());

        return isolateFailedPage(
          definition,
          state,
          page,
          "unreadable-opening",
          cacheReason,
          "hold-all",
          limits,
          false,
        );
      }
    }

    if (outcome.discoveredYards !== undefined) {
      for (const yard of outcome.discoveredYards) {
        if (!state.discoveredYards.some((existing) => existing.code === yard.code)) {
          state.discoveredYards.push(yard);
        }
      }
    }

    if (outcome.yardGuardFailure !== undefined) state.guardFailures.push(outcome.yardGuardFailure);

    if (outcome.unreadable !== undefined) {
      state.unreadableSlices.push(outcome.unreadable);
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
    }

    if (!isSecondRead && outcome.enrichmentDiscrepancies !== undefined) {
      for (const item of outcome.enrichmentDiscrepancies) state.enrichmentDiscrepancies.push(item);
    }

    const allYards = resolveAllYards(definition, state.discoveredYards);
    const emittedCars = outcome.cars ?? [];
    const basePageKey = originPageKey(page.key);
    const emittedYardCodes = new Set<string>();

    for (const obs of emittedCars) {
      if (!isSecondRead) state.counts = { ...state.counts, raw: state.counts.raw + 1 };

      const yard = allYards.find((candidate) => candidate.code === obs.yardCode);

      if (yard === undefined) {
        if (!isSecondRead) {
          recordRejection(state, obs.yardCode, `Unknown yard code "${obs.yardCode}".`, null);
        }

        continue;
      }

      VehicleResult.$match(definition.toVehicle(obs.row, yard), {
        Accepted: ({ vehicle }) => {
          if (!isValidCensusVehicle(vehicle)) {
            if (!isSecondRead) {
              recordRejection(state, yard.code, "Invalid CensusVehicle schema.", null);
            }

            return;
          }

          if (vehicle.locationCode !== yard.code) {
            if (!isSecondRead) {
              recordRejection(
                state,
                yard.code,
                `Vehicle locationCode "${vehicle.locationCode}" != "${yard.code}".`,
                vehicle.vin,
                obs.identityKey,
              );
            }

            return;
          }

          emittedYardCodes.add(yard.code);

          if (isSecondRead) {
            state.stagedClosingVehicles.push({
              identityKey: obs.identityKey,
              pageKey: basePageKey,
              vehicle,
            });

            return;
          }

          let yardVins = state.seenOpeningVinsByYard.get(yard.code);

          if (yardVins === undefined) {
            yardVins = new Set<string>();
            state.seenOpeningVinsByYard.set(yard.code, yardVins);
          }

          if (yardVins.has(vehicle.vin)) {
            state.counts = { ...state.counts, duplicates: state.counts.duplicates + 1 };

            return;
          }

          yardVins.add(vehicle.vin);
          state.stagedOpeningVehicles.push({
            identityKey: obs.identityKey,
            pageKey: basePageKey,
            vehicle,
          });
          state.stagedObservedVins.push({
            vin: vehicle.vin,
            yardCode: yard.code,
            identityKey: obs.identityKey,
            accepted: true,
            rejectionReason: null,
          });
          state.counts = { ...state.counts, accepted: state.counts.accepted + 1 };
        },
        Rejected: ({ reason, vin }) => {
          if (!isSecondRead) {
            recordRejection(state, yard.code, reason, vin ?? null, obs.identityKey);
          }
        },
      });
    }

    if (!isSecondRead && outcome.rejected !== undefined) {
      for (const rej of outcome.rejected) {
        state.counts = { ...state.counts, raw: state.counts.raw + 1 };
        recordRejection(state, rej.yardCode, rej.detail ?? rej.reason, rej.vin);
      }
    }

    if (!isSecondRead) {
      const candidateYards = new Set<string>(emittedYardCodes);

      if (page.kind === "listing" && page.yardCode !== undefined) candidateYards.add(page.yardCode);

      const isClosingEligible =
        page.kind === "listing" ||
        ((page.kind === "enrichment" || page.kind === "detail") && emittedYardCodes.size > 0);

      for (const yardCode of candidateYards) {
        if (
          isClosingEligible &&
          !state.closingCandidates.some((e) => e.key === page.key && e.yardCode === yardCode)
        ) {
          state.closingCandidates.push({ ...page, yardCode });
        }

        upsertYardStats(state.yardStats, yardCode, {
          listingPages: isClosingEligible ? 1 : 0,
          observedRows: emittedCars.filter((obs) => obs.yardCode === yardCode).length,
          claimedTotal:
            outcome.claimedTotal?.scope === "yard" ? outcome.claimedTotal.count : undefined,
        });
      }
    }

    if (!isSecondRead && outcome.next !== undefined) {
      for (const nextReq of outcome.next) {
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
