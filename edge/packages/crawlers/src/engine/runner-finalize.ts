import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS, EngineLimits } from "./limits.ts";
import {
  EngineProgress,
  YARD_PART_KEY,
  type EnginePartStore,
  type PartRecord,
  type PartStoreError,
  type RunKeyScope,
  type StagedVehicleEntry,
  type VehiclePartRef,
} from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  type CensusVehicle,
  type JsonValue,
  type KeptVehicleRef,
  type KeptYardReason,
  type PriorRunSnapshot,
  type YardDefinition,
  type YardOutcome,
} from "./public.ts";
import { validCanonicalVin, type ChunkStepState } from "./runner-step.ts";

interface YardCandidate {
  readonly yard: YardDefinition;
  readonly priorCount: number;
  readonly publishedEntries: readonly StagedVehicleEntry[];
  readonly keptVehicles: readonly KeptVehicleRef[];
  readonly totalAccounted: number;
  readonly unsettledShareRatio: number;
  readonly confirmed: number;
  readonly waiting: number;
  readonly dropped: number;
}

const norm = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase();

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
    } else map.set(key, v);
  }

  return map;
}

function matchSlicePrior(
  yardCode: string,
  part: PartRecord,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
  priorVehicles: readonly CensusVehicle[],
): readonly CensusVehicle[] {
  const byKey = sliceIndex.get(`${yardCode}::${part.partKey}`.toLowerCase());

  if (byKey && byKey.length > 0) return byKey;

  const mk = norm(part.make);
  const md = norm(part.model);

  return mk.length === 0 && md.length === 0
    ? []
    : priorVehicles.filter(
        (v) =>
          (mk.length === 0 || norm(v.make) === mk) && (md.length === 0 || norm(v.model) === md),
      );
}

function evaluateYard<TState extends JsonValue | undefined>(
  yard: YardDefinition,
  yardEntries: readonly StagedVehicleEntry[],
  stepState: ChunkStepState<TState>,
  priorVehicles: readonly CensusVehicle[],
  priorCount: number,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
): YardCandidate | YardOutcome {
  const kept = (reason: KeptYardReason, detail: string, observedCount: number | null) =>
    VerifiedYardOutcomes.kept({ code: yard.code, reason, detail, priorCount, observedCount });

  const held = stepState.heldYards.find((e) => e.yardCode === yard.code);

  if (held !== undefined) return kept(held.reason, held.detail, null);

  const yardParts = stepState.partRecords.filter((r) => r.yardCode === yard.code);
  const yardPart = yardParts.find((r) => r.partKey === YARD_PART_KEY);
  const sliceParts = yardParts.filter((r) => r.partKey !== YARD_PART_KEY);

  if (yardPart === undefined || yardPart.pagesCompleted === 0) {
    return kept("no-pages-visited", `No page completed for ${yard.code}.`, null);
  }

  const publishedEntries = [...yardEntries];
  const hold = (r: KeptYardReason, d: string) => kept(r, d, publishedEntries.length);
  const publishedVins = new Set(publishedEntries.map((e) => e.vehicle.vin.toUpperCase()));
  const activeDisc = stepState.enrichmentDiscrepancies.filter((d) => d.yardCode === yard.code);
  const stockMap = indexUniqueStocks([...priorVehicles, ...publishedEntries.map((e) => e.vehicle)]);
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

    if (match !== undefined && c !== null && !publishedVins.has(c)) {
      publishedVins.add(c);
      publishedEntries.push({
        identityKey: item.stockNumber,
        pageKey: "prior-roster-confirmed",
        partKey: YARD_PART_KEY,
        vehicle: c === match.vin ? match : { ...match, vin: c },
      });
      confirmed += 1;
    } else if (match === undefined || c === null) waiting += 1;
  }

  const pubByPart = new Map<string, number>();

  for (const e of publishedEntries)
    pubByPart.set(e.partKey.toLowerCase(), (pubByPart.get(e.partKey.toLowerCase()) ?? 0) + 1);

  const keptVehicles: KeptVehicleRef[] = [];
  const keptVins = new Set<string>();
  let sliceUnsettled = 0;

  const keepPrior = (
    vin: string,
    year: number,
    reason: string,
    source: "unreadable-slice" | "two-list-conflict",
  ) => {
    const c = validCanonicalVin(vin, year);

    if (c === null || publishedVins.has(c) || keptVins.has(c)) return;
    keptVins.add(c);
    keptVehicles.push({ vin: c, reason, source });
  };

  for (const item of conflictItems) {
    const matched =
      (item.stockNumber.trim().length > 0 ? stockMap.get(norm(item.stockNumber)) : undefined) ??
      (item.vin !== null ? priorVehicles.find((pv) => norm(pv.vin) === norm(item.vin)) : undefined);

    if (matched !== undefined)
      keepPrior(matched.vin, matched.year, item.detail, "two-list-conflict");
  }

  let totalsError: string | null = yardParts.some((p) => p.pageTotalFailed)
    ? `${yard.code}: page stated total disagreed with unique vehicles read.`
    : null;

  for (const slice of sliceParts) {
    const unique = (pubByPart.get(slice.partKey.toLowerCase()) ?? 0) + slice.crossSliceObserved;
    const counted = unique + slice.rejectedOrBadRows;

    const notRead =
      slice.failedOrIncomplete ||
      slice.emptyUnconfirmed ||
      slice.pageTotalFailed ||
      (slice.claimedTotal !== null && counted < slice.claimedTotal);

    if (totalsError === null && slice.claimedTotal !== null && !slice.failedOrIncomplete) {
      const err = EngineLimits.statedTotalDisagreement(counted, slice.claimedTotal);

      if (err !== null) totalsError = `${yard.code} slice "${slice.partKey}": ${err}`;
    }

    if (!notRead) continue;

    const matched = matchSlicePrior(yard.code, slice, sliceIndex, priorVehicles);

    if (slice.failedOrIncomplete) {
      if (slice.claimedTotal === null || matched.length < slice.claimedTotal)
        return hold(
          "unreadable-slice-unmatched-prior",
          `Unreadable slice "${slice.partKey}" matched ${matched.length}/${String(slice.claimedTotal)} prior cars.`,
        );

      sliceUnsettled += Math.max(matched.length, slice.claimedTotal);
    } else if (slice.emptyUnconfirmed && unique === 0 && matched.length === 0)
      return hold("unreadable-opening", `Slice "${slice.partKey}" empty unconfirmed.`);

    for (const pv of matched)
      keepPrior(
        pv.vin,
        pv.year,
        slice.reason ?? "Part came up short or not read.",
        "unreadable-slice",
      );
  }

  // Exact VIN or exact stock match on a bad row keeps that prior car; nothing else.
  for (const bad of stepState.badRows) {
    if (bad.yardCode !== yard.code) continue;
    const vinTok = norm(bad.vin);
    const stockTok = norm(bad.stockNumber);

    if (vinTok.length === 0 && stockTok.length === 0) continue;

    for (const pv of priorVehicles) {
      if (
        (vinTok.length > 0 && norm(pv.vin) === vinTok) ||
        (stockTok.length > 0 && norm(pv.stockNumber) === stockTok)
      ) {
        keepPrior(pv.vin, pv.year, `Bad row matched VIN/stock: ${bad.reason}`, "unreadable-slice");
      }
    }
  }

  let totalRejected = 0;
  let nonFailedRejected = 0;

  for (const p of yardParts) {
    totalRejected += p.rejectedOrBadRows;

    if (!p.failedOrIncomplete) nonFailedRejected += p.rejectedOrBadRows;
  }

  const totalAccounted =
    publishedEntries.length + waiting + totalRejected + sliceUnsettled + conflictItems.length;

  if (yardPart.emptyUnconfirmed && priorVehicles.length === 0)
    return hold("unreadable-opening", `Yard ${yard.code} had unconfirmed empty page.`);

  const yardNotRead =
    yardPart.failedOrIncomplete ||
    yardPart.emptyUnconfirmed ||
    yardPart.pageTotalFailed ||
    (yardPart.claimedTotal !== null && totalAccounted < yardPart.claimedTotal);

  if (yardNotRead && sliceParts.length === 0) {
    for (const pv of priorVehicles)
      keepPrior(pv.vin, pv.year, yardPart.reason ?? "Yard part not read.", "unreadable-slice");
  }

  if (totalsError === null && yardPart.claimedTotal !== null) {
    const err = EngineLimits.statedTotalDisagreement(totalAccounted, yardPart.claimedTotal);

    if (err !== null) totalsError = `${yard.code}: ${err}`;
  }

  const keptSlices = keptVehicles.filter((k) => k.source === "unreadable-slice").length;

  const unsettled =
    Math.max(keptSlices, sliceUnsettled + nonFailedRejected) +
    Math.max(keptVehicles.length - keptSlices, conflictItems.length) +
    waiting;

  const denom = Math.max(priorCount, totalAccounted);
  const unsettledShareRatio = denom > 0 ? unsettled / denom : unsettled > 0 ? 1 : 0;
  const coverage = publishedEntries.length + keptVehicles.length;

  const confirmedEmpty =
    yardPart.confirmedEmpty &&
    totalRejected === 0 &&
    !yardPart.emptyUnconfirmed &&
    !yardPart.failedOrIncomplete;

  if (unsettledShareRatio > ENGINE_LIMITS.notReadMaxRatio)
    return hold(
      activeDisc.length > 0 ? "unsettled-share-cap-exceeded" : "unreadable-slice-cap-exceeded",
      `Not-read share ${(unsettledShareRatio * 100).toFixed(1)}% > 30%.`,
    );

  if (coverage === 0 && !confirmedEmpty)
    return hold("unreadable-opening", `Yard ${yard.code} produced 0 cars without confirmed-empty.`);

  if (totalsError !== null) return hold("claimed-total-mismatch", totalsError);

  if (coverage < yard.initialMinimumCount)
    return hold(
      "below-minimum-floor",
      `Yard ${yard.code} coverage ${coverage} < floor ${yard.initialMinimumCount}.`,
    );

  return {
    yard,
    priorCount,
    publishedEntries,
    keptVehicles,
    totalAccounted,
    unsettledShareRatio,
    confirmed,
    waiting,
    dropped,
  };
}

export function finalizeRunYards<TState extends JsonValue | undefined>(input: {
  readonly yards: readonly YardDefinition[];
  readonly entries: readonly StagedVehicleEntry[];
  readonly stepState: ChunkStepState<TState>;
  readonly priorState?: PriorRunSnapshot | undefined;
  readonly partStore: EnginePartStore;
  readonly scope: RunKeyScope;
  readonly emitWarning?: ((warning: string) => void) | undefined;
}): Effect.Effect<
  {
    readonly outcomes: readonly YardOutcome[];
    readonly finalVehicleParts: readonly VehiclePartRef[];
  },
  PartStoreError
> {
  return Effect.gen(function* () {
    const entriesByYard = new Map<string, StagedVehicleEntry[]>();

    for (const e of input.entries) {
      const code = e.vehicle.locationCode;
      entriesByYard.set(code, [...(entriesByYard.get(code) ?? []), e]);
    }

    const sliceIndex = new Map<string, readonly CensusVehicle[]>();

    for (const [k, v] of input.priorState?.priorVehiclesByYardSlice ?? [])
      sliceIndex.set(k.toLowerCase(), v);

    const priorByYard = input.priorState?.priorVehiclesByYard;

    const priorCountOf = (code: string) =>
      Math.max(
        input.priorState?.priorCountsByYard.get(code) ?? 0,
        priorByYard?.get(code)?.length ?? 0,
      );

    const evaluated = input.yards.map((yard) =>
      evaluateYard(
        yard,
        entriesByYard.get(yard.code) ?? [],
        input.stepState,
        priorByYard?.get(yard.code) ?? [],
        priorCountOf(yard.code),
        sliceIndex,
      ),
    );

    const candidates = evaluated.filter((r): r is YardCandidate => !("_tag" in r));

    const sourceTotalError =
      input.stepState.sourceClaimedTotal !== null && candidates.length === input.yards.length
        ? EngineLimits.statedTotalDisagreement(
            candidates.reduce((sum, c) => sum + c.totalAccounted, 0),
            input.stepState.sourceClaimedTotal,
          )
        : null;

    const seenByVin = new Map<string, string[]>();
    const omittedSeen = new Set<string>();
    const keptWinner = new Map<string, string>();

    if (sourceTotalError === null) {
      for (const c of candidates)
        for (const e of c.publishedEntries) {
          const vin = e.vehicle.vin.toUpperCase();
          const list = seenByVin.get(vin) ?? [];

          if (!list.includes(c.yard.code)) list.push(c.yard.code);
          seenByVin.set(vin, list);
        }

      for (const [vin, yards] of seenByVin) {
        const firstYard = yards[0];

        if (yards.length < 2 || firstYard === undefined) continue;

        const priorOwners = yards.filter((code) =>
          (priorByYard?.get(code) ?? []).some((v) => v.vin.toUpperCase() === vin),
        );

        const singlePrior = priorOwners.length === 1 ? priorOwners[0] : undefined;
        const winner = singlePrior ?? firstYard;
        const omitted = yards.filter((code) => code !== winner);

        for (const code of omitted) omittedSeen.add(`${code}::${vin}`);
        input.emitWarning?.(
          `Cross-yard VIN ${vin} seen in [${yards.join(", ")}]; published in ${winner} (${singlePrior ? "prior owner" : "first yard"}), omitted from [${omitted.join(", ")}].`,
        );
      }
    }

    const acceptedEntries: StagedVehicleEntry[] = [];

    const outcomes: YardOutcome[] = evaluated.map((res) => {
      if ("_tag" in res) return res;

      if (sourceTotalError !== null) {
        return VerifiedYardOutcomes.kept({
          code: res.yard.code,
          reason: "claimed-total-mismatch",
          detail: sourceTotalError,
          priorCount: res.priorCount,
          observedCount: res.publishedEntries.length,
        });
      }

      const published = res.publishedEntries.filter(
        (e) => !omittedSeen.has(`${res.yard.code}::${e.vehicle.vin.toUpperCase()}`),
      );

      const keptVehicles = res.keptVehicles.filter((k) => {
        const vin = k.vin.toUpperCase();
        const prev = keptWinner.get(vin);

        if (seenByVin.has(vin)) return false;

        if (prev !== undefined && prev !== res.yard.code) {
          input.emitWarning?.(
            `Cross-yard kept VIN ${vin} in [${prev}, ${res.yard.code}]; kept in ${prev} (first yard), omitted from [${res.yard.code}].`,
          );

          return false;
        }

        keptWinner.set(vin, res.yard.code);

        return true;
      });

      acceptedEntries.push(...published);

      return VerifiedYardOutcomes.accepted({
        yard: res.yard,
        observedCount: published.length,
        keptVehicles,
        confirmedFromPriorRoster: res.confirmed,
        waitingForVinCount: res.waiting,
        enrichmentOnlyDroppedCount: res.dropped,
        unsettledShareRatio: res.unsettledShareRatio,
      });
    });

    for (const code of new Set([
      ...(input.priorState?.priorCountsByYard.keys() ?? []),
      ...(input.priorState?.priorVehiclesByYard?.keys() ?? []),
    ])) {
      if (input.yards.some((y) => y.code === code)) continue;

      outcomes.push(
        VerifiedYardOutcomes.kept({
          code,
          reason: "no-pages-visited",
          detail: `Prior yard "${code}" vanished from source roster.`,
          priorCount: priorCountOf(code),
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
        ),
      );
    }

    return { outcomes, finalVehicleParts };
  });
}
