import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Effect, Result, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { compareContacts, recordContactFindings, type ContactFinding } from "./contacts.ts";
import { EngineLimits, type ResolvedEngineLimits } from "./limits.ts";
import {
  classifyMirroredPhotoReuse,
  formatUtcMonth,
  type EnginePhotoMirror,
} from "./photo-mirror.ts";
import {
  YARD_PART_KEY,
  type BadRowRecord,
  type EngineCounts,
  type HeldYardRecord,
  type PartRecord,
  type PendingPhotoMirrorEntry,
  type PhotoCircuitState,
  type StagedVehicleEntry,
  type SyntheticFacts,
  type VehiclePartRef,
} from "./progress.ts";
import {
  classifyPhotoHeadFailure,
  isPhotoCircuitTripped,
  isPhotoHeadTransportFailure,
  recordPhotoCircuitFailure,
  recordPhotoCircuitSuccess,
  recordPhotoDiagnosticSummary,
  type PhotoDiagnosticSummary,
} from "./runner-photos.ts";
import {
  CensusVehicle,
  PageBody,
  VehicleResult,
  type JsonValue,
  type PageRequest,
  type PageSlice,
  type PriorRunSnapshot,
  type ReadOutcome,
  type RejectedVehicleContext,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import {
  EngineTransport,
  TransportFailure,
  computeChallengeCooldownMs,
  computeDeferredCooldownMs,
  findOriginRateBudget,
  type ChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";

export interface RejectedVehicleDiagnostic {
  readonly yardCode: string;
  readonly reason: string;
  readonly vin: string | null;
  readonly context?: RejectedVehicleContext | undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface RealVinIdentity {
  readonly sig: string;
  readonly facts: SyntheticFacts;
}

export interface ChunkStepState<TState extends JsonValue | undefined> {
  readonly waiting: PageRequest[];
  readonly doneKeySet: Set<string>;
  readonly pageAttempts: Record<string, number>;
  readonly originChallengeDeferrals: Record<string, number>;
  readonly partRecords: Mutable<PartRecord>[];
  readonly badRows: BadRowRecord[];
  readonly enrichmentDiscrepancies: RosterEnrichmentDiscrepancy[];
  readonly heldYards: HeldYardRecord[];
  readonly contactFindings: ContactFinding[];
  readonly duplicateYardIds: Record<string, SyntheticFacts[]>;
  readonly duplicatesByYard: Record<string, number>;
  readonly discoveredYards: YardDefinition[];
  readonly stagedVehicles: StagedVehicleEntry[];
  readonly pendingPhotoMirrors: PendingPhotoMirrorEntry[];
  readonly vehicleParts: VehiclePartRef[];
  readonly seenYardVins: Set<string>;
  readonly seenCountByYard: Map<string, number>;
  readonly seenPartVins: Set<string>;
  readonly seenSyntheticByKey: Map<string, SyntheticFacts>;
  readonly seenRealSigsByKey: Map<string, Set<string>>;
  priorImageByYardVin?: Map<string, string | null> | undefined;
  readonly rejectedDetails: RejectedVehicleDiagnostic[];
  readonly photoCheckFailures: Map<string, PhotoDiagnosticSummary>;
  readonly photoMirrorWarnings: Map<string, PhotoDiagnosticSummary>;
  readonly photoCircuitByKey: Record<string, PhotoCircuitState>;
  readonly originRequestTimes: Record<string, number[]>;
  readonly originConsecutiveRateLimits: Record<string, number>;
  readonly counts: Mutable<EngineCounts>;
  sourceClaimedTotal: number | null;
  sourceState: TState;
  pagesExecutedThisChunk: number;
  photoMirrorsExecutedThisChunk: number;
}

export type PageStepDirective =
  | { readonly kind: "next" }
  | { readonly kind: "continue-chunk" }
  | {
      readonly kind: "defer";
      readonly deferMs: number;
      readonly reason: string;
      readonly httpStatus?: number | undefined;
    }
  | { readonly kind: "retry-later"; readonly retryAfterMs: number; readonly reason: string }
  | { readonly kind: "restart-retry-later"; readonly retryAfterMs: number; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

export interface PageStepContext<TRow, TState extends JsonValue | undefined> {
  readonly definition: SourceDefinition<TRow, TState>;
  readonly page: PageRequest;
  readonly state: ChunkStepState<TState>;
  readonly limits: ResolvedEngineLimits;
  readonly transports: TransportRegistry;
  readonly session: ChunkTransportSession;
  readonly retryLaterCount: number;
  readonly priorRun?: PriorRunSnapshot | undefined;
  readonly photoMirror?: EnginePhotoMirror | undefined;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly emitWarning: (warning: string) => void;
}

const isValidCensusVehicle = Schema.is(CensusVehicle);

export function syntheticFacts(
  v: Pick<CensusVehicle, "year" | "make" | "model" | "row" | "availableDate">,
): SyntheticFacts {
  const make = normalizeCanonicalMake(v.make);

  const model =
    VehicleName.modelKey(make, v.model) ??
    VehicleName.modelName(make, v.model)
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/gu, "");

  return {
    ymm: `${v.year}|${make.toUpperCase()}|${model}`,
    row: v.row?.trim().toUpperCase() || null,
    availableDate: v.availableDate?.trim() || null,
  };
}

export function realVinIdentity(
  v: Pick<CensusVehicle, "year" | "make" | "model" | "row" | "availableDate" | "detailsUrl">,
  policy?: SourceDefinition<never>["realVinConflictPolicy"],
): RealVinIdentity {
  return {
    sig: JSON.stringify([
      v.year,
      normalizeCanonicalMake(v.make).toUpperCase(),
      v.model.trim().toUpperCase(),
      policy === "quarantine-on-ymm-mismatch" ? "" : (v.detailsUrl ?? "").trim(),
    ]),
    facts: syntheticFacts(v),
  };
}

export function mergeSyntheticFacts(a: SyntheticFacts, b: SyntheticFacts): SyntheticFacts | null {
  return a.ymm !== b.ymm ||
    (a.row !== null && b.row !== null && a.row !== b.row) ||
    (a.availableDate !== null && b.availableDate !== null && a.availableDate !== b.availableDate)
    ? null
    : { ymm: a.ymm, row: a.row ?? b.row, availableDate: a.availableDate ?? b.availableDate };
}

export function validCanonicalVin(vin: string, year: number): string | null {
  const canonical = inventoryVin(vin, String(year));

  return canonical === null || /^(.)\1+$/u.test(canonical) ? null : canonical;
}

function resolvePageOrigin(url: string, fallbackBaseUrl: string): string {
  return URL.parse(url)?.origin ?? URL.parse(fallbackBaseUrl)?.origin ?? fallbackBaseUrl;
}

export function resolveAllYards<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
  discovered: readonly YardDefinition[],
): readonly YardDefinition[] {
  return definition.yards.kind === "static" ? definition.yards.yards : discovered;
}

function getPart(
  records: Mutable<PartRecord>[],
  yardCode: string,
  partKey: string,
  info?: Pick<PageSlice, "make" | "model" | "advertisedCount">,
): Mutable<PartRecord> {
  const lower = partKey.toLowerCase();
  let part = records.find((r) => r.yardCode === yardCode && r.partKey.toLowerCase() === lower);

  if (part === undefined) {
    part = {
      yardCode,
      partKey,
      make: null,
      model: null,
      pagesCompleted: 0,
      crossSliceObserved: 0,
      rejectedOrBadRows: 0,
      claimedTotal: null,
      failedOrIncomplete: false,
      emptyUnconfirmed: false,
      pageTotalFailed: false,
      confirmedEmpty: false,
      reason: null,
    };
    records.push(part);
  }

  if (info?.make) part.make ??= info.make;

  if (info?.model) part.model ??= info.model;

  if (info?.advertisedCount !== undefined)
    part.claimedTotal = Math.max(part.claimedTotal ?? 0, info.advertisedCount);

  return part;
}

function holdYard(
  heldYards: HeldYardRecord[],
  yardCode: string,
  reason: HeldYardRecord["reason"],
  detail: string,
): void {
  if (!heldYards.some((e) => e.yardCode === yardCode)) heldYards.push({ yardCode, reason, detail });
}

function targetYards(
  explicit: string | undefined,
  pageYard: string | undefined,
  yardByCode: ReadonlyMap<string, YardDefinition>,
): readonly string[] {
  if (explicit !== undefined && yardByCode.has(explicit)) return [explicit];

  if (pageYard !== undefined && yardByCode.has(pageYard)) return [pageYard];

  return [...yardByCode.keys()];
}

function isolateFailedPage<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  yardReason: "transport-blocked" | "unreadable-opening",
  detail: string,
  unscopedMode: "hold-all" | "retry-later" | "failed",
  markDone = true,
  countedBytes = 0,
): PageStepDirective {
  const { definition, state, page, limits } = ctx;

  const done = (): PageStepDirective => {
    if (markDone) {
      state.doneKeySet.add(page.key);
      state.pagesExecutedThisChunk += 1;

      if (countedBytes > 0) {
        state.counts.pagesDone += 1;
        state.counts.totalBytes += countedBytes;
      }
    }

    return { kind: "next" };
  };

  if (page.yardCode !== undefined && page.slice !== undefined) {
    const sp = getPart(state.partRecords, page.yardCode, page.slice.key, page.slice);
    sp.failedOrIncomplete = true;
    sp.reason ??= detail;
    getPart(state.partRecords, page.yardCode, YARD_PART_KEY).pagesCompleted += 1;

    if (sp.claimedTotal === null) {
      holdYard(state.heldYards, page.yardCode, yardReason, detail);
    }

    return done();
  }

  if (page.yardCode !== undefined) {
    holdYard(state.heldYards, page.yardCode, yardReason, detail);

    return done();
  }

  if (unscopedMode === "hold-all") {
    const allYards = resolveAllYards(definition, state.discoveredYards);

    if (allYards.length > 0) {
      for (const y of allYards) holdYard(state.heldYards, y.code, yardReason, detail);

      return done();
    }
  }

  state.waiting.unshift(page);

  return unscopedMode === "retry-later"
    ? {
        kind: "retry-later",
        retryAfterMs: computeDeferredCooldownMs(null, limits),
        reason: detail,
      }
    : { kind: "failed", reason: detail };
}

function pauseOnWallBudget<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
): PageStepDirective {
  const attempts = (ctx.state.pageAttempts[ctx.page.key] ?? 0) + 1;
  ctx.state.pageAttempts[ctx.page.key] = attempts;

  if (attempts >= ctx.limits.maxAttemptsPerPage) {
    return isolateFailedPage(
      ctx,
      "transport-blocked",
      `Page "${ctx.page.key}" exhausted ${ctx.limits.maxAttemptsPerPage} attempts.`,
      "failed",
    );
  }

  ctx.state.waiting.unshift(ctx.page);

  return { kind: "continue-chunk" };
}

function recordRejection<TState extends JsonValue | undefined>(
  state: ChunkStepState<TState>,
  yardCode: string,
  partKey: string,
  reason: string,
  vin: string | null,
  targets: readonly string[],
  context?: RejectedVehicleContext,
): void {
  state.counts.rejected += 1;
  state.rejectedDetails.push(
    context === undefined ? { yardCode, reason, vin } : { yardCode, reason, vin, context },
  );

  const hintYear = context?.year ?? 2020;

  const exactVin =
    (vin !== null ? validCanonicalVin(vin, hintYear) : null) ??
    (context?.partialVin ? validCanonicalVin(context.partialVin, hintYear) : null);

  const exactStock = context?.stockNumber?.trim() ? context.stockNumber.trim() : null;
  const detailsUrl = context?.detailsUrl?.trim() ? context.detailsUrl.trim() : null;

  const extraVins: string[] = [];

  for (const rawExtra of context?.extraVins ?? []) {
    const canonical = validCanonicalVin(rawExtra, hintYear);

    if (canonical !== null && canonical !== exactVin && !extraVins.includes(canonical)) {
      extraVins.push(canonical);
    }
  }

  for (const t of targets) {
    getPart(state.partRecords, t, partKey).rejectedOrBadRows += 1;

    let badRow: BadRowRecord = {
      yardCode: t,
      partKey,
      vin: exactVin,
      stockNumber: exactStock,
      reason,
    };

    if (detailsUrl !== null) badRow = { ...badRow, detailsUrl };

    if (extraVins.length > 0) badRow = { ...badRow, extraVins };

    state.badRows.push(badRow);
  }
}

function processCars<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  outcome: ReadOutcome<TRow, TState>,
  yardByCode: ReadonlyMap<string, YardDefinition>,
  partKey: string,
) {
  const { definition, state, page } = ctx;
  const pageVinsByYard = new Map<string, Set<string>>();
  const pageSyntheticSeen = new Set<string>();
  const pageConflictUsedIdx = new Map<string, Set<number>>();

  const getPriorImageUrl = (yardVinKey: string): string | null => {
    if (state.priorImageByYardVin === undefined) {
      const map = new Map<string, string | null>();

      for (const [code, list] of ctx.priorRun?.priorVehiclesByYard ?? []) {
        for (const pv of list) {
          const vin = VehicleKey.isSynthetic(pv.vin) ? pv.vin : pv.vin.toUpperCase();
          map.set(`${code}::${vin}`, pv.imageUrl);
        }
      }

      state.priorImageByYardVin = map;
    }

    return state.priorImageByYardVin.get(yardVinKey) ?? null;
  };

  const currentMonth = formatUtcMonth(ctx.now());

  const reject = (
    code: string,
    reason: string,
    vin: string | null,
    context?: RejectedVehicleContext,
  ) =>
    recordRejection(
      state,
      code,
      partKey,
      reason,
      vin,
      targetYards(code, page.yardCode, yardByCode),
      context,
    );

  for (const obs of outcome.cars ?? []) {
    state.counts.raw += 1;
    const yard = yardByCode.get(obs.yardCode);

    if (yard === undefined) {
      reject(obs.yardCode, `Unknown yard code "${obs.yardCode}".`, null);
      continue;
    }

    const identityKey = obs.identityKey.trim();
    let res;

    try {
      res = definition.toVehicle(obs.row, yard);
    } catch (cause) {
      reject(
        yard.code,
        `toVehicle threw: ${cause instanceof Error ? cause.message : String(cause)}`,
        null,
      );
      continue;
    }

    if (VehicleResult.$is("Rejected")(res)) {
      reject(yard.code, res.reason, res.vin ?? null, res.context);
      continue;
    }

    const { vehicle } = res;
    const allowYardId = definition.identityMode === "vin-or-yard-id";

    const canonicalVin =
      allowYardId || isValidCensusVehicle(vehicle)
        ? validCanonicalVin(vehicle.vin, vehicle.year)
        : null;

    const syntheticVin =
      allowYardId && canonicalVin === null && vehicle.stockNumber !== null
        ? VehicleKey.format({
            source: definition.source,
            yard: yard.code,
            yardId: vehicle.stockNumber,
          })
        : null;

    const resolvedVin = canonicalVin ?? syntheticVin;

    let stagedVehicle =
      resolvedVin !== null
        ? vehicle.vin === resolvedVin
          ? vehicle
          : { ...vehicle, vin: resolvedVin }
        : allowYardId
          ? { ...vehicle, vin: vehicle.vin || "MISSING" }
          : vehicle;

    if (!isValidCensusVehicle(allowYardId ? stagedVehicle : vehicle)) {
      reject(yard.code, "Invalid CensusVehicle schema.", null);
      continue;
    }

    const err =
      identityKey.length === 0
        ? "Blank identityKey."
        : resolvedVin === null
          ? allowYardId
            ? "Missing valid VIN and non-empty yard ID."
            : `Invalid or placeholder VIN "${vehicle.vin}".`
          : vehicle.locationCode !== yard.code
            ? `Vehicle locationCode "${vehicle.locationCode}" != "${yard.code}".`
            : null;

    if (err !== null || resolvedVin === null) {
      const { stockNumber, vin: partialVin, year, make, model } = vehicle;
      reject(yard.code, err ?? "Invalid VIN.", canonicalVin, {
        stockNumber,
        partialVin,
        year,
        make,
        model,
      });
      continue;
    }

    const pv = pageVinsByYard.get(yard.code) ?? new Set<string>();
    pv.add(resolvedVin);
    pageVinsByYard.set(yard.code, pv);

    const yardVinKey = `${yard.code}::${resolvedVin}`;
    const partVinKey = `${yard.code}::${partKey.toLowerCase()}::${resolvedVin}`;

    const strictRealVin =
      syntheticVin === null &&
      (definition.realVinConflictPolicy === "quarantine-on-identity-mismatch" ||
        definition.realVinConflictPolicy === "quarantine-on-ymm-mismatch");

    if (state.seenYardVins.has(yardVinKey)) {
      if (strictRealVin) {
        const currSig = realVinIdentity(stagedVehicle, definition.realVinConflictPolicy).sig;
        const seenSigs = state.seenRealSigsByKey.get(yardVinKey) ?? new Set<string>();

        if (!seenSigs.has(currSig)) {
          seenSigs.add(currSig);
          state.seenRealSigsByKey.set(yardVinKey, seenSigs);
          // Stage every distinct (VIN, identity) sighting into R2 parts so
          // finalization runs chunk-invariant transitive conflict closure.
          state.stagedVehicles.push({
            identityKey,
            pageKey: page.key,
            partKey,
            vehicle: stagedVehicle,
          });
          state.counts.duplicates += 1;
          continue;
        }
      }

      if (syntheticVin !== null) {
        const curr = syntheticFacts(stagedVehicle);
        const priorConflict = state.duplicateYardIds[yardVinKey];

        if (priorConflict !== undefined) {
          const used = pageConflictUsedIdx.get(yardVinKey) ?? new Set<number>();

          const idx = priorConflict.findIndex(
            (f, i) => !used.has(i) && mergeSyntheticFacts(f, curr) !== null,
          );

          if (idx >= 0) {
            const existing = priorConflict[idx];
            const merged = existing !== undefined ? mergeSyntheticFacts(existing, curr) : null;

            if (merged !== null) priorConflict[idx] = merged;
            used.add(idx);
          } else {
            used.add(priorConflict.length);
            priorConflict.push(curr);
          }

          pageConflictUsedIdx.set(yardVinKey, used);
          state.counts.duplicates += 1;
          state.duplicatesByYard[yard.code] = (state.duplicatesByYard[yard.code] ?? 0) + 1;
          continue;
        }

        const prev = state.seenSyntheticByKey.get(yardVinKey);
        const samePageRepeat = pageSyntheticSeen.has(yardVinKey);

        const merged =
          samePageRepeat || prev === undefined ? null : mergeSyntheticFacts(prev, curr);

        if (merged === null) {
          const list = prev !== undefined ? [prev, curr] : [curr];
          state.duplicateYardIds[yardVinKey] = list;
          pageConflictUsedIdx.set(
            yardVinKey,
            new Set(samePageRepeat && prev !== undefined ? [0, 1] : [list.length - 1]),
          );
          state.counts.accepted = Math.max(0, state.counts.accepted - 1);
          state.counts.duplicates += 2;
          state.duplicatesByYard[yard.code] = (state.duplicatesByYard[yard.code] ?? 0) + 2;
          continue;
        }

        pageSyntheticSeen.add(yardVinKey);
        state.seenSyntheticByKey.set(yardVinKey, merged);
        state.stagedVehicles.push({
          identityKey,
          pageKey: page.key,
          partKey,
          vehicle: stagedVehicle,
        });
      }

      if (partKey !== YARD_PART_KEY && !state.seenPartVins.has(partVinKey)) {
        state.seenPartVins.add(partVinKey);
        getPart(state.partRecords, yard.code, partKey, page.slice).crossSliceObserved += 1;
      } else {
        state.counts.duplicates += 1;
        state.duplicatesByYard[yard.code] = (state.duplicatesByYard[yard.code] ?? 0) + 1;
      }

      continue;
    }

    if (obs.photoMirror !== undefined) {
      const priorImageUrl = getPriorImageUrl(yardVinKey);
      const decision = classifyMirroredPhotoReuse(priorImageUrl, currentMonth);

      if (decision.kind === "reuse") {
        stagedVehicle = { ...stagedVehicle, imageUrl: decision.imageUrl };
      } else if (
        ctx.photoMirror === undefined ||
        isPhotoCircuitTripped(state.photoCircuitByKey, "mirror", yard.code)
      ) {
        stagedVehicle = {
          ...stagedVehicle,
          imageUrl: decision.kind === "recopy" ? decision.priorImageUrl : null,
        };
      } else {
        const fallbackUrl = decision.kind === "recopy" ? decision.priorImageUrl : null;
        const pendingVehicle = { ...stagedVehicle, imageUrl: fallbackUrl };

        state.seenYardVins.add(yardVinKey);
        state.seenCountByYard.set(yard.code, (state.seenCountByYard.get(yard.code) ?? 0) + 1);
        state.seenPartVins.add(partVinKey);

        if (syntheticVin !== null) {
          pageSyntheticSeen.add(yardVinKey);
          state.seenSyntheticByKey.set(yardVinKey, syntheticFacts(pendingVehicle));
        } else if (strictRealVin) {
          const sigs = state.seenRealSigsByKey.get(yardVinKey) ?? new Set<string>();
          sigs.add(realVinIdentity(pendingVehicle, definition.realVinConflictPolicy).sig);
          state.seenRealSigsByKey.set(yardVinKey, sigs);
        }

        state.pendingPhotoMirrors.push({
          identityKey,
          pageKey: page.key,
          partKey,
          vehicle: pendingVehicle,
          photoMirror: obs.photoMirror,
        });
        continue;
      }
    }

    state.seenYardVins.add(yardVinKey);
    state.seenCountByYard.set(yard.code, (state.seenCountByYard.get(yard.code) ?? 0) + 1);
    state.seenPartVins.add(partVinKey);

    if (syntheticVin !== null) {
      pageSyntheticSeen.add(yardVinKey);
      state.seenSyntheticByKey.set(yardVinKey, syntheticFacts(stagedVehicle));
    } else if (strictRealVin) {
      const sigs = state.seenRealSigsByKey.get(yardVinKey) ?? new Set<string>();
      sigs.add(realVinIdentity(stagedVehicle, definition.realVinConflictPolicy).sig);
      state.seenRealSigsByKey.set(yardVinKey, sigs);
    }

    state.stagedVehicles.push({
      identityKey,
      pageKey: page.key,
      partKey,
      vehicle: stagedVehicle,
    });
    state.counts.accepted += 1;
  }

  let totalUnique = 0;

  for (const set of pageVinsByYard.values()) totalUnique += set.size;

  return { pageVinsByYard, totalUnique };
}

class ReadError {
  constructor(readonly message: string) {}
}

function fetchAndReadOnce<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  bypassCache?: boolean,
): Effect.Effect<
  { readonly body: PageBody; readonly outcome: ReadOutcome<TRow, TState> },
  TransportFailure | ReadError
> {
  return EngineTransport.executePageWithRead({
    site: ctx.definition.site,
    page: ctx.page,
    limits: ctx.limits,
    transports: ctx.transports,
    session: ctx.session,
    now: ctx.now,
    sleep: ctx.sleep,
    bypassCache,
    attemptOffset: (ctx.state.pageAttempts[ctx.page.key] ?? 0) + ctx.retryLaterCount,
    originRequestTimes: ctx.state.originRequestTimes,
    read: (body) =>
      Promise.resolve(
        ctx.definition.read(ctx.page, body, {
          state: ctx.state.sourceState,
          priorRun: ctx.priorRun,
          seenCountByYard: ctx.state.seenCountByYard,
        }),
      ),
    mapReadError: (cause) =>
      new ReadError(cause instanceof Error ? cause.message : `Source read threw: ${String(cause)}`),
  }).pipe(Effect.map(({ body, result }) => ({ body, outcome: result })));
}

function readSyntheticPhotoMiss<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
  status: number,
): Effect.Effect<
  { readonly body: PageBody; readonly outcome: ReadOutcome<TRow, TState> },
  ReadError
> {
  const body: PageBody = {
    finalUrl: ctx.page.url,
    status,
    fetchedAt: ctx.now(),
    cache: { cfCacheStatus: null, ageSeconds: null },
    contentType: null,
    bytes: 0,
    body: "",
  };

  return Effect.tryPromise({
    try: () =>
      Promise.resolve(
        ctx.definition.read(ctx.page, body, {
          state: ctx.state.sourceState,
          priorRun: ctx.priorRun,
        }),
      ),
    catch: (cause) =>
      new ReadError(cause instanceof Error ? cause.message : `Source read threw: ${String(cause)}`),
  }).pipe(Effect.map((outcome) => ({ body, outcome })));
}

export function executeSinglePageStep<TRow, TState extends JsonValue | undefined>(
  ctx: PageStepContext<TRow, TState>,
): Effect.Effect<PageStepDirective> {
  return Effect.gen(function* () {
    const { definition, page, state, limits } = ctx;
    const partKey = page.slice?.key ?? YARD_PART_KEY;
    const isPhotoHeadCheck = page.method === "HEAD" && page.expectedMime === "image/*";
    const headYard = page.yardCode ?? "unknown";
    let shortCircuitedPhotoHead = false;
    let pageBody: PageBody | null = null;
    let outcome: ReadOutcome<TRow, TState>;

    if (isPhotoHeadCheck && isPhotoCircuitTripped(state.photoCircuitByKey, "head", headYard)) {
      shortCircuitedPhotoHead = true;
      const fallback = yield* Effect.result(readSyntheticPhotoMiss(ctx, 0));

      if (Result.isFailure(fallback)) {
        return isolateFailedPage(ctx, "unreadable-opening", fallback.failure.message, "failed");
      }

      pageBody = fallback.success.body;
      outcome = fallback.success.outcome;
    } else {
      const first = yield* Effect.result(fetchAndReadOnce(ctx));

      if (Result.isFailure(first)) {
        const err = first.failure;

        if (err instanceof ReadError)
          return isolateFailedPage(ctx, "unreadable-opening", err.message, "failed");

        if (TransportFailure.$is("ChunkWallBudgetExceeded")(err)) {
          if (!isPhotoHeadCheck) return pauseOnWallBudget(ctx);

          const attempts = (state.pageAttempts[page.key] ?? 0) + 1;
          state.pageAttempts[page.key] = attempts;

          if (attempts < limits.maxAttemptsPerPage) {
            state.waiting.unshift(page);

            return { kind: "continue-chunk" };
          }
        }

        if (isPhotoHeadCheck) {
          const info = classifyPhotoHeadFailure(err);

          recordPhotoDiagnosticSummary(
            state.photoCheckFailures,
            headYard,
            info.reasonKey,
            `${page.key}: ${info.detail}`,
          );

          if (isPhotoHeadTransportFailure(err)) {
            recordPhotoCircuitFailure(
              state.photoCircuitByKey,
              "head",
              headYard,
              limits.photoCircuitBreakerThreshold,
              ctx.emitWarning,
            );
          } else {
            recordPhotoCircuitSuccess(state.photoCircuitByKey, "head", headYard);
          }

          const fallback = yield* Effect.result(readSyntheticPhotoMiss(ctx, info.status));

          if (Result.isFailure(fallback)) {
            return isolateFailedPage(ctx, "unreadable-opening", fallback.failure.message, "failed");
          }

          pageBody = fallback.success.body;
          outcome = fallback.success.outcome;
        } else {
          const isRateLimited = TransportFailure.$is("RateLimited")(err);
          const isRateLimitChallenge = isRateLimited && err.challenge === true;
          const originBudget = findOriginRateBudget(definition.site, page.url);

          const isChallenge =
            definition.site.challengePolicy === "defer" && TransportFailure.$is("Challenge")(err);

          const pageOrigin = resolvePageOrigin(page.url, definition.site.baseUrl);

          const isDeferrableHttp =
            TransportFailure.$is("HttpError")(err) &&
            page.deferrableStatuses?.includes(err.status) === true;

          const isTransientTransport =
            (TransportFailure.$is("NetworkError")(err) || TransportFailure.$is("Timeout")(err)) &&
            (limits.maxRetries === 0 || definition.onPageFailure === undefined);

          const deferHttpStatus = isRateLimited
            ? err.httpStatus
            : TransportFailure.$is("HttpError")(err)
              ? err.status
              : undefined;

          const configuredStatusDeferMs =
            deferHttpStatus !== undefined
              ? definition.site.deferDelayMsByStatus?.[deferHttpStatus]
              : undefined;

          const deferPage = (requestedWaitMs: number | null = null): PageStepDirective => {
            if (isRateLimited && originBudget !== undefined) {
              state.waiting.unshift(page);
              const consecutive = (state.originConsecutiveRateLimits[originBudget.key] ?? 0) + 1;
              state.originConsecutiveRateLimits[originBudget.key] = consecutive;

              if (consecutive >= originBudget.maxConsecutiveDeferrals) {
                return {
                  kind: "failed",
                  reason: `Origin "${originBudget.key}" stopped after ${consecutive} consecutive rate-limit deferrals (${err.detail}).`,
                };
              }

              const rawDelay =
                err.retryAfterMs !== null && err.retryAfterMs > 0
                  ? err.retryAfterMs
                  : originBudget.fallbackCooldownMs;

              const maxCap = Math.max(
                limits.retryAfterDeferCapMs,
                originBudget.windowMs,
                originBudget.fallbackCooldownMs,
              );

              return {
                kind: "defer",
                deferMs: Math.max(1_000, Math.min(rawDelay, maxCap)),
                reason: err.detail,
                ...(deferHttpStatus !== undefined ? { httpStatus: deferHttpStatus } : undefined),
              };
            }

            state.waiting.unshift(page);

            return {
              kind: "defer",
              deferMs: computeDeferredCooldownMs(
                isRateLimited
                  ? (err.retryAfterMs ?? configuredStatusDeferMs ?? requestedWaitMs ?? null)
                  : (requestedWaitMs ?? configuredStatusDeferMs ?? null),
                limits,
              ),
              reason: err.detail,
              ...(deferHttpStatus !== undefined ? { httpStatus: deferHttpStatus } : undefined),
            };
          };

          const deferChallenge = (attempts: number): PageStepDirective => {
            const hasOtherOriginWaiting = state.waiting.some(
              (w) => resolvePageOrigin(w.url, definition.site.baseUrl) !== pageOrigin,
            );

            if (hasOtherOriginWaiting) state.waiting.push(page);
            else state.waiting.unshift(page);

            return {
              kind: "defer",
              deferMs: computeChallengeCooldownMs(
                isChallenge ? err.retryAfterMs : null,
                attempts,
                limits,
              ),
              reason: err.detail,
            };
          };

          let challengeBudgetExhausted = false;

          if (isChallenge) {
            const originDeferrals = (state.originChallengeDeferrals[pageOrigin] ?? 0) + 1;
            state.originChallengeDeferrals[pageOrigin] = originDeferrals;

            if (originDeferrals <= limits.maxChallengeDeferrals) {
              return deferChallenge(originDeferrals);
            }

            challengeBudgetExhausted = true;
          } else if (isRateLimited && !isRateLimitChallenge) {
            if (originBudget !== undefined) return deferPage();

            if (definition.onPageFailure === undefined) return deferPage();

            const attempts = (state.pageAttempts[page.key] ?? 0) + 1;
            state.pageAttempts[page.key] = attempts;

            if (attempts < limits.maxAttemptsPerPage) return deferPage();
          } else if (isDeferrableHttp || isTransientTransport) {
            const attempts = (state.pageAttempts[page.key] ?? 0) + 1;
            state.pageAttempts[page.key] = attempts;

            const schedule = page.deferBackoffMs;

            if (schedule !== undefined && schedule.length > 0) {
              if (attempts <= schedule.length) {
                return deferPage(schedule[attempts - 1] ?? null);
              }
            } else if (attempts < limits.maxAttemptsPerPage) {
              return deferPage();
            }
          }

          const recovered = definition.onPageFailure?.(
            page,
            {
              kind: "transport",
              detail: err.detail,
              status: TransportFailure.$is("HttpError")(err)
                ? err.status
                : TransportFailure.$is("Challenge")(err)
                  ? 403
                  : isRateLimited
                    ? 429
                    : undefined,
              rateLimited: isRateLimited ? true : undefined,
              challenge:
                isRateLimitChallenge || TransportFailure.$is("Challenge")(err) ? true : undefined,
            },
            {
              state: state.sourceState,
              priorRun: ctx.priorRun,
              seenCountByYard: state.seenCountByYard,
            },
          );

          if (recovered === undefined || recovered === null) {
            if (isRateLimited) return deferPage();

            if (challengeBudgetExhausted) {
              const detail = `Origin ${pageOrigin} exhausted ${limits.maxChallengeDeferrals} challenge deferrals: ${err.detail}`;
              const heldCodes = new Set<string>();

              if (page.yardCode !== undefined) {
                holdYard(state.heldYards, page.yardCode, "transport-blocked", detail);
                heldCodes.add(page.yardCode);
              }

              for (let i = state.waiting.length - 1; i >= 0; i -= 1) {
                const queued = state.waiting[i];

                if (
                  queued?.yardCode !== undefined &&
                  resolvePageOrigin(queued.url, definition.site.baseUrl) === pageOrigin
                ) {
                  holdYard(state.heldYards, queued.yardCode, "transport-blocked", detail);
                  heldCodes.add(queued.yardCode);
                  state.doneKeySet.add(queued.key);
                  state.waiting.splice(i, 1);
                }
              }

              if (heldCodes.size > 0) {
                ctx.emitWarning(
                  `Origin ${pageOrigin} exhausted ${limits.maxChallengeDeferrals} challenge deferrals; held ${heldCodes.size} yard(s) on this origin.`,
                );
              }

              return isolateFailedPage(ctx, "transport-blocked", detail, "retry-later");
            }

            return isolateFailedPage(ctx, "transport-blocked", err.detail, "retry-later");
          }

          ctx.emitWarning(`Recovered failed page ${page.key}: ${err.detail}`);
          outcome = recovered;
        }
      } else {
        if (isPhotoHeadCheck) {
          recordPhotoCircuitSuccess(state.photoCircuitByKey, "head", headYard);
        } else {
          const originBudget = findOriginRateBudget(definition.site, page.url);

          if (originBudget !== undefined && state.originConsecutiveRateLimits[originBudget.key]) {
            state.originConsecutiveRateLimits[originBudget.key] = 0;
          }
        }

        pageBody = first.success.body;
        outcome = first.success.outcome;
      }
    }

    const isCarPage =
      page.kind === "listing" || page.kind === "enrichment" || page.kind === "detail";

    const hasYardGuardFailure = (current: ReadOutcome<TRow, TState>) =>
      current.yardGuardFailure !== undefined || (current.yardGuardFailures?.length ?? 0) > 0;

    const isCachedGuardFailure = (body: PageBody, current: ReadOutcome<TRow, TState>) =>
      !isPhotoHeadCheck &&
      (hasYardGuardFailure(current) || current.retryable?.kind === "soft-blocked") &&
      PageBody.isServedFromCache(body.cache);

    const needsFresh = (body: PageBody, current: ReadOutcome<TRow, TState>) =>
      isCachedGuardFailure(body, current) ||
      (isCarPage &&
        !(page.method === "HEAD" && body.status >= 200 && body.status < 300) &&
        (PageBody.isStaleOrOverAged(body.cache, limits.maxCacheAgeSeconds) ||
          ((current.cars?.length ?? 0) === 0 &&
            (current.bufferedCount ?? 0) === 0 &&
            PageBody.isServedFromCache(body.cache))));

    if (pageBody !== null && needsFresh(pageBody, outcome)) {
      if (isPhotoHeadCheck) {
        recordPhotoDiagnosticSummary(
          state.photoCheckFailures,
          headYard,
          `stale-cache-${pageBody.status}`,
          `${page.key}: HTTP ${pageBody.status} (cf=${String(pageBody.cache.cfCacheStatus)}, age=${String(pageBody.cache.ageSeconds)})`,
        );
      } else {
        const cachedGuardFailure = isCachedGuardFailure(pageBody, outcome);

        ctx.emitWarning(
          cachedGuardFailure
            ? `Cached page failed yard guard for ${page.url}; retrying uncached.`
            : `Stale or cached-empty page for ${page.url}; retrying uncached.`,
        );

        const retry = yield* Effect.result(fetchAndReadOnce(ctx, true));

        if (
          Result.isFailure(retry) &&
          !(retry.failure instanceof ReadError) &&
          TransportFailure.$is("ChunkWallBudgetExceeded")(retry.failure)
        ) {
          return pauseOnWallBudget(ctx);
        }

        if (
          Result.isSuccess(retry) &&
          (hasYardGuardFailure(retry.success.outcome) ||
            retry.success.outcome.retryable !== undefined)
        ) {
          pageBody = retry.success.body;
          outcome = retry.success.outcome;
        } else if (
          Result.isSuccess(retry) &&
          !needsFresh(retry.success.body, retry.success.outcome) &&
          (!cachedGuardFailure ||
            ((!isCarPage ||
              (retry.success.outcome.cars?.length ?? 0) > 0 ||
              (retry.success.outcome.bufferedCount ?? 0) > 0 ||
              retry.success.outcome.empty?.kind === "confirmed-empty") &&
              retry.success.outcome.empty?.kind !== "transient-empty" &&
              retry.success.outcome.unreadable === undefined))
        ) {
          pageBody = retry.success.body;
          outcome = retry.success.outcome;
        } else if (!cachedGuardFailure) {
          const finalCache = Result.isSuccess(retry) ? retry.success.body.cache : pageBody.cache;

          return isolateFailedPage(
            ctx,
            "unreadable-opening",
            `Stale or cached-empty page (cf=${String(finalCache.cfCacheStatus)}, age=${String(finalCache.ageSeconds)}).`,
            "hold-all",
            true,
            pageBody.bytes,
          );
        }
      }
    }

    if (pageBody !== null && !isPhotoHeadCheck && PageBody.isCacheHitWithoutAge(pageBody.cache)) {
      ctx.emitWarning(`Cache HIT without Age header for ${page.url} (${page.kind}); accepted.`);
    }

    for (const warning of outcome.warnings ?? []) ctx.emitWarning(warning);

    if (outcome.softBlocked !== undefined) {
      if (outcome.state !== undefined) state.sourceState = outcome.state;

      if (page.yardCode !== undefined) {
        return isolateFailedPage(
          ctx,
          "transport-blocked",
          outcome.softBlocked.reason,
          "retry-later",
        );
      }

      state.waiting.unshift(page);

      return {
        kind: "retry-later",
        retryAfterMs: computeDeferredCooldownMs(outcome.softBlocked.retryAfterMs ?? null, limits),
        reason: outcome.softBlocked.reason,
      };
    }

    if (outcome.retryable !== undefined) {
      if (outcome.retryable.kind === "soft-blocked") {
        const attempts = (state.pageAttempts[page.key] ?? 0) + 1;
        state.pageAttempts[page.key] = attempts;

        if (attempts < limits.maxAttemptsPerPage) {
          state.waiting.unshift(page);

          return {
            kind: "defer",
            deferMs: computeDeferredCooldownMs(null, limits),
            reason: outcome.retryable.reason,
          };
        }

        return isolateFailedPage(
          ctx,
          "transport-blocked",
          outcome.retryable.reason,
          "retry-later",
          true,
          pageBody?.bytes ?? 0,
        );
      }

      return {
        kind: "restart-retry-later",
        retryAfterMs: computeDeferredCooldownMs(null, limits),
        reason: outcome.retryable.reason,
      };
    }

    const originKey = URL.parse(page.url)?.origin ?? page.url;

    if (outcome.clearSessionCookies === true) {
      ctx.session.cookiesByOrigin.delete(originKey);
    }

    if (outcome.sessionCookies !== undefined) {
      const jar = ctx.session.cookiesByOrigin.get(originKey) ?? new Map<string, string>();

      for (const [name, value] of Object.entries(outcome.sessionCookies)) {
        jar.set(name, value);
      }

      ctx.session.cookiesByOrigin.set(originKey, jar);
    }

    for (const yard of outcome.discoveredYards ?? []) {
      if (!state.discoveredYards.some((e) => e.code === yard.code))
        state.discoveredYards.push(yard);
    }

    const allYards = resolveAllYards(definition, state.discoveredYards);
    const yardByCode = new Map(allYards.map((y) => [y.code, y] as const));

    for (const observation of outcome.contacts ?? []) {
      const yard = yardByCode.get(observation.yardCode);

      if (yard !== undefined)
        recordContactFindings(state.contactFindings, compareContacts(observation, yard));
    }

    const guardFailures = [
      ...(outcome.yardGuardFailure !== undefined ? [outcome.yardGuardFailure] : []),
      ...(outcome.yardGuardFailures ?? []),
    ];

    for (const failure of guardFailures) {
      const holdReason =
        failure.reason === "yard-disabled" ? "owner-or-config-changed" : failure.reason;

      for (const code of targetYards(failure.yardCode, undefined, yardByCode)) {
        holdYard(state.heldYards, code, holdReason, failure.detail);
      }
    }

    const emittedCars = outcome.cars ?? [];

    if (outcome.unreadable !== undefined) {
      const u = outcome.unreadable;

      if (yardByCode.has(u.yardCode)) {
        const sp = getPart(state.partRecords, u.yardCode, u.sliceKey, u);
        sp.failedOrIncomplete = true;
        sp.reason ??= u.reason;
      } else {
        const d = isolateFailedPage(
          ctx,
          "unreadable-opening",
          `Unreadable slice referenced unknown yard "${u.yardCode}".`,
          "hold-all",
          false,
        );

        if (d.kind !== "next") return d;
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
      for (const code of targetYards(undefined, page.yardCode, yardByCode)) {
        getPart(state.partRecords, code, YARD_PART_KEY).confirmedEmpty = true;

        if (page.slice !== undefined)
          getPart(state.partRecords, code, page.slice.key, page.slice).confirmedEmpty = true;
      }
    }

    const obs = processCars(ctx, outcome, yardByCode, partKey);

    for (const item of outcome.enrichmentDiscrepancies ?? [])
      state.enrichmentDiscrepancies.push(item);

    for (const rej of outcome.rejected ?? []) {
      state.counts.raw += 1;
      recordRejection(
        state,
        rej.yardCode,
        partKey,
        rej.detail ?? rej.reason,
        rej.vin,
        targetYards(rej.yardCode, page.yardCode, yardByCode),
        rej.context,
      );
    }

    for (const [code, count] of Object.entries(outcome.yardClaimedTotals ?? {})) {
      if (yardByCode.has(code))
        getPart(state.partRecords, code, YARD_PART_KEY, { advertisedCount: count });
    }

    if (outcome.claimedTotal?.scope === "yard" && page.yardCode === undefined) {
      if (allYards.length === 1 && allYards[0] !== undefined) {
        getPart(state.partRecords, allYards[0].code, YARD_PART_KEY, {
          advertisedCount: outcome.claimedTotal.count,
        });
      } else {
        state.sourceClaimedTotal = Math.max(
          state.sourceClaimedTotal ?? 0,
          outcome.claimedTotal.count,
        );
      }
    }

    const isNon2xxChallenge =
      pageBody !== null &&
      (pageBody.status < 200 || pageBody.status >= 300) &&
      emittedCars.length === 0 &&
      (outcome.rejected?.length ?? 0) === 0 &&
      outcome.empty === undefined &&
      outcome.unreadable === undefined &&
      (outcome.next?.length ?? 0) > 0;

    const touched = new Set<string>(obs.pageVinsByYard.keys());

    if (!isNon2xxChallenge) {
      if (page.yardCode !== undefined && yardByCode.has(page.yardCode)) touched.add(page.yardCode);
      else if (page.yardCode === undefined && isCarPage)
        for (const y of allYards) touched.add(y.code);
    }

    for (const yardCode of touched) {
      const observed =
        page.yardCode === undefined
          ? obs.totalUnique
          : (obs.pageVinsByYard.get(yardCode)?.size ?? 0);

      const pageMismatch =
        outcome.claimedTotal?.scope === "page" &&
        EngineLimits.statedTotalDisagreement(observed, outcome.claimedTotal.count) !== null;

      const emptyUnconfirmed =
        isCarPage &&
        (page.yardCode === undefined
          ? emittedCars.length === 0
          : emittedCars.every((c) => c.yardCode !== yardCode)) &&
        (outcome.bufferedCount ?? 0) === 0 &&
        outcome.empty?.kind !== "confirmed-empty" &&
        outcome.unreadable === undefined;

      const yp = getPart(state.partRecords, yardCode, YARD_PART_KEY);

      const sp =
        page.slice !== undefined || outcome.claimedTotal?.scope === "slice"
          ? getPart(state.partRecords, yardCode, page.slice?.key ?? page.key, page.slice)
          : null;

      if (outcome.claimedTotal?.scope === "yard" && page.yardCode !== undefined) {
        yp.claimedTotal = Math.max(yp.claimedTotal ?? 0, outcome.claimedTotal.count);
      }

      if (sp !== null && outcome.claimedTotal?.scope === "slice") {
        sp.claimedTotal = Math.max(sp.claimedTotal ?? 0, outcome.claimedTotal.count);
      }

      for (const part of sp !== null ? [yp, sp] : [yp]) {
        part.pagesCompleted += 1;
        part.pageTotalFailed ||= pageMismatch;
      }

      (sp ?? yp).emptyUnconfirmed ||= emptyUnconfirmed;
    }

    const freshNext: PageRequest[] = [];
    const seenKeys = new Set(state.waiting.map((e) => e.key));

    for (const nextReq of outcome.next ?? []) {
      if (!state.doneKeySet.has(nextReq.key) && !seenKeys.has(nextReq.key)) {
        seenKeys.add(nextReq.key);
        freshNext.push(nextReq);
      }
    }

    if (outcome.nextPlacement === "front") state.waiting.unshift(...freshNext);
    else state.waiting.push(...freshNext);

    if (outcome.state !== undefined) state.sourceState = outcome.state;

    state.doneKeySet.add(page.key);
    state.counts.pagesDone += 1;
    state.counts.totalBytes += pageBody?.bytes ?? 0;

    if (!shortCircuitedPhotoHead) state.pagesExecutedThisChunk += 1;

    return { kind: "next" };
  });
}
