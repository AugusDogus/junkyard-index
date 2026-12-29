import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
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
  type SyntheticFacts,
  type VehiclePartRef,
} from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  type CensusVehicle,
  type JsonValue,
  type KeptVehicleRef,
  type KeptYardReason,
  type PriorRunSnapshot,
  type RealVinConflictPolicy,
  type YardDefinition,
  type YardOutcome,
} from "./public.ts";
import {
  realVinIdentity,
  syntheticFacts,
  validCanonicalVin,
  type ChunkStepState,
} from "./runner-step.ts";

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

const vinKey = (vin: string): string => {
  const trimmed = vin.trim();

  return VehicleKey.isSynthetic(trimmed)
    ? (VehicleKey.withGeneration(trimmed, 1) ?? trimmed)
    : trimmed.toUpperCase();
};

function sameMake(a: CensusVehicle, b: CensusVehicle): boolean {
  const am = normalizeCanonicalMake(a.make);
  const as = a.sourceMake ? normalizeCanonicalMake(a.sourceMake) : null;
  const bm = normalizeCanonicalMake(b.make);
  const bs = b.sourceMake ? normalizeCanonicalMake(b.sourceMake) : null;

  return am === bm || (bs !== null && am === bs) || (as !== null && (as === bm || as === bs));
}

function factMatchesPrior(fact: SyntheticFacts, pv: CensusVehicle): boolean {
  const [yearStr, makeUpper] = fact.ymm.split("|");

  if (yearStr !== String(pv.year) || !makeUpper) return false;

  const pm = normalizeCanonicalMake(pv.make).toUpperCase();
  const ps = pv.sourceMake ? normalizeCanonicalMake(pv.sourceMake).toUpperCase() : null;

  return makeUpper === pm || (ps !== null && makeUpper === ps);
}

const OPTIONAL_FIELDS = [
  "row",
  "availableDate",
  "imageUrl",
  "color",
  "engine",
  "trim",
  "transmission",
  "section",
  "space",
  "detailsUrl",
  "partsUrl",
  "pricesUrl",
] as const;

function collapseSyntheticSighting(prev: CensusVehicle, next: CensusVehicle): CensusVehicle {
  const count = (v: CensusVehicle) => OPTIONAL_FIELDS.filter((k) => Boolean(v[k]?.trim())).length;
  const [w, f] = count(next) > count(prev) ? [next, prev] : [prev, next];
  const merged = { ...w };

  for (const k of OPTIONAL_FIELDS) if (!merged[k]?.trim() && f[k]?.trim()) merged[k] = f[k];

  return merged;
}

function detectIdSchemeChurn(
  yardCode: string,
  priorVehicles: readonly CensusVehicle[],
  publishedEntries: readonly StagedVehicleEntry[],
): string | null {
  const priorIds = new Set<string>();
  const priorYmm = new Map<string, number>();
  let priorCount = 0;

  for (const v of priorVehicles) {
    const p = VehicleKey.parse(v.vin);

    if (!p) continue;
    priorCount += 1;
    priorIds.add(p.idNorm);
    const k = syntheticFacts(v).ymm;
    priorYmm.set(k, (priorYmm.get(k) ?? 0) + 1);
  }

  if (priorCount < 20) return null;

  let idShared = 0;
  let ymmShared = 0;

  for (const { vehicle } of publishedEntries) {
    const p = VehicleKey.parse(vehicle.vin);

    if (!p) continue;

    if (priorIds.has(p.idNorm)) idShared += 1;
    const k = syntheticFacts(vehicle).ymm;
    const rem = priorYmm.get(k) ?? 0;

    if (rem > 0) {
      priorYmm.set(k, rem - 1);
      ymmShared += 1;
    }
  }

  const idOverlap = idShared / priorCount;
  const ymmOverlap = ymmShared / priorCount;

  return idOverlap < 0.15 && ymmOverlap >= 0.6
    ? `Yard ${yardCode} non-VIN ID overlap ${(idOverlap * 100).toFixed(1)}% (<15%) with ${(ymmOverlap * 100).toFixed(1)}% YMM overlap (>=60%) across ${priorCount} prior cars.`
    : null;
}

function indexUniqueStocks(vehicles: readonly CensusVehicle[]) {
  const map = new Map<string, CensusVehicle>();
  const dupes = new Set<string>();

  for (const v of vehicles) {
    const key = norm(v.stockNumber);

    if (key.length === 0 || dupes.has(key)) continue;
    const prev = map.get(key);

    if (prev !== undefined && vinKey(prev.vin) !== vinKey(v.vin)) {
      map.delete(key);
      dupes.add(key);
    } else map.set(key, v);
  }

  return map;
}

function sliceModelKey(make: string, model: string): string | null {
  const mk = VehicleName.makeKey(make);

  if (!mk) return null;

  const trimmedMake = make.trim();
  const trimmedModel = model.trim();

  const stripped =
    trimmedMake.length > 0 && trimmedModel.toUpperCase().startsWith(`${trimmedMake.toUpperCase()} `)
      ? trimmedModel.slice(trimmedMake.length).trim()
      : trimmedModel;

  const md = VehicleName.modelKey(make, stripped) ?? VehicleName.modelKey(make, trimmedModel);

  return md ? `${mk}\0${md}` : null;
}

function isNonModelPriorUrl(
  detailsUrl: string | null,
  sharedDetailsUrls: ReadonlySet<string> | undefined,
): boolean {
  if (detailsUrl === null || detailsUrl.trim().length === 0) return true;

  return sharedDetailsUrls?.has(detailsUrl.trim()) === true;
}

function matchSlicePrior(
  yardCode: string,
  part: PartRecord,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
  priorVehicles: readonly CensusVehicle[],
  sharedDetailsUrls: ReadonlySet<string> | undefined,
  readModelKeys: ReadonlySet<string>,
): readonly CensusVehicle[] {
  const byKey = sliceIndex.get(`${yardCode}::${part.partKey}`.toLowerCase());

  if (byKey && byKey.length > 0) return byKey;

  const sliceMakeKey = part.make !== null ? VehicleName.makeKey(part.make) : null;

  const targetModelKey =
    part.make !== null && part.model !== null ? sliceModelKey(part.make, part.model) : null;

  const matchesNonModelPrior = (v: CensusVehicle): boolean => {
    if (!isNonModelPriorUrl(v.detailsUrl, sharedDetailsUrls)) return false;

    if (sliceMakeKey === null) return false;

    const vMakeKey = VehicleName.makeKey(v.make);

    const vSourceMakeKey =
      v.sourceMake !== null && v.sourceMake !== undefined && v.sourceMake.trim().length > 0
        ? VehicleName.makeKey(v.sourceMake)
        : null;

    if (vMakeKey !== sliceMakeKey && vSourceMakeKey !== sliceMakeKey) return false;

    const primaryKey = sliceModelKey(v.make, v.model);
    const sourceKey = vSourceMakeKey !== null ? sliceModelKey(v.sourceMake ?? "", v.model) : null;

    if (
      targetModelKey !== null &&
      (primaryKey === targetModelKey || sourceKey === targetModelKey)
    ) {
      return true;
    }

    // Fallback matching legacy urgiis-kept-yards.ts: an arrivals-URL prior car
    // whose make matches the unreadable slice and whose VPIC-normalized model
    // (e.g. Dodge Ram <-> DODGE 1500 PICKUP) was not read in full during this run.
    const matchedReadModel =
      (primaryKey !== null && readModelKeys.has(primaryKey)) ||
      (sourceKey !== null && readModelKeys.has(sourceKey));

    return !matchedReadModel;
  };

  if (part.partKey.startsWith("https://") || part.partKey.startsWith("http://")) {
    const prefix = part.partKey.endsWith("/") ? part.partKey : `${part.partKey}/`;

    return priorVehicles.filter(
      (v) => v.detailsUrl?.startsWith(prefix) === true || matchesNonModelPrior(v),
    );
  }

  if (part.partKey.startsWith("/")) {
    const prefix = part.partKey.endsWith("/") ? part.partKey : `${part.partKey}/`;

    return priorVehicles.filter((v) => {
      const parsed = v.detailsUrl !== null ? URL.parse(v.detailsUrl) : null;

      return (parsed !== null && parsed.pathname.startsWith(prefix)) || matchesNonModelPrior(v);
    });
  }

  const mk = norm(part.make);
  const md = norm(part.model);

  return mk.length === 0 && md.length === 0
    ? []
    : priorVehicles.filter(
        (v) =>
          (mk.length === 0 || norm(v.make) === mk) && (md.length === 0 || norm(v.model) === md),
      );
}

interface ConflictGraphNode {
  readonly vins: readonly string[];
  readonly dest: string | null;
  readonly sig: string | null;
  readonly isBad: boolean;
  readonly entryIndex: number | null;
}

function collectQuarantinedRealVins<TState extends JsonValue | undefined>(
  yardCode: string,
  yardEntries: readonly StagedVehicleEntry[],
  stepState: ChunkStepState<TState>,
  sharedDetailsUrls?: ReadonlySet<string> | undefined,
): Map<string, number> {
  const nodes: ConflictGraphNode[] = [];
  const byVin = new Map<string, number[]>();
  const byDest = new Map<string, number[]>();

  const addNode = (node: ConflictGraphNode) => {
    const idx = nodes.length;
    nodes.push(node);

    for (const v of node.vins) {
      const list = byVin.get(v);

      if (list === undefined) byVin.set(v, [idx]);
      else list.push(idx);
    }

    if (node.dest !== null) {
      const list = byDest.get(node.dest);

      if (list === undefined) byDest.set(node.dest, [idx]);
      else list.push(idx);
    }
  };

  for (let i = 0; i < yardEntries.length; i += 1) {
    const entry = yardEntries[i];

    if (entry === undefined || VehicleKey.isSynthetic(entry.vehicle.vin)) continue;

    const vin = vinKey(entry.vehicle.vin);
    const rawDest = entry.vehicle.detailsUrl?.trim() || null;
    const dest = rawDest !== null && sharedDetailsUrls?.has(rawDest) !== true ? rawDest : null;

    addNode({
      vins: [vin],
      dest,
      sig: realVinIdentity(entry.vehicle).sig,
      isBad: false,
      entryIndex: i,
    });
  }

  for (const bad of stepState.badRows) {
    if (bad.yardCode !== yardCode) continue;

    const vins: string[] = [];

    if (bad.vin !== null && bad.vin.trim().length > 0 && !VehicleKey.isSynthetic(bad.vin)) {
      vins.push(vinKey(bad.vin));
    }

    for (const extra of bad.extraVins ?? []) {
      const k = vinKey(extra);

      if (!VehicleKey.isSynthetic(extra) && !vins.includes(k)) vins.push(k);
    }

    const rawDest = bad.detailsUrl?.trim() || null;
    const dest = rawDest !== null && sharedDetailsUrls?.has(rawDest) !== true ? rawDest : null;

    if (vins.length === 0 && dest === null) continue;

    addNode({
      vins,
      dest,
      sig: null,
      isBad: true,
      entryIndex: null,
    });
  }

  const quarantined = new Set<number>();

  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i]?.isBad === true) quarantined.add(i);
  }

  for (const indices of byVin.values()) {
    const sigs = new Set<string>();

    for (const idx of indices) {
      const sig = nodes[idx]?.sig;

      if (sig !== null && sig !== undefined) sigs.add(sig);
    }

    if (sigs.size > 1) {
      for (const idx of indices) quarantined.add(idx);
    }
  }

  for (const indices of byDest.values()) {
    const vins = new Set<string>();

    for (const idx of indices) {
      for (const v of nodes[idx]?.vins ?? []) vins.add(v);
    }

    if (vins.size > 1) {
      for (const idx of indices) quarantined.add(idx);
    }
  }

  const queue = [...quarantined];
  const visitedKeys = new Set<string>();

  for (let qi = 0; qi < queue.length; qi += 1) {
    const idx = queue[qi];
    const node = idx !== undefined ? nodes[idx] : undefined;

    if (node === undefined) continue;

    for (const v of node.vins) {
      const vk = `v:${v}`;

      if (visitedKeys.has(vk)) continue;
      visitedKeys.add(vk);

      for (const neighbor of byVin.get(v) ?? []) {
        if (!quarantined.has(neighbor)) {
          quarantined.add(neighbor);
          queue.push(neighbor);
        }
      }
    }

    if (node.dest !== null) {
      const dk = `d:${node.dest}`;

      if (!visitedKeys.has(dk)) {
        visitedKeys.add(dk);

        for (const neighbor of byDest.get(node.dest) ?? []) {
          if (!quarantined.has(neighbor)) {
            quarantined.add(neighbor);
            queue.push(neighbor);
          }
        }
      }
    }
  }

  const quarantinedCounts = new Map<string, number>();

  for (const idx of quarantined) {
    const node = nodes[idx];

    if (node === undefined || node.isBad) continue;

    for (const v of node.vins) {
      quarantinedCounts.set(v, (quarantinedCounts.get(v) ?? 0) + 1);
    }
  }

  return quarantinedCounts;
}

function evaluateYard<TState extends JsonValue | undefined>(
  yard: YardDefinition,
  yardEntries: readonly StagedVehicleEntry[],
  stepState: ChunkStepState<TState>,
  priorVehicles: readonly CensusVehicle[],
  priorCount: number,
  sliceIndex: ReadonlyMap<string, readonly CensusVehicle[]>,
  notReadMaxRatio: number,
  realVinConflictPolicy: RealVinConflictPolicy | undefined,
  sharedDetailsUrls: ReadonlySet<string> | undefined,
  emitWarning?: ((warning: string) => void) | undefined,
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

  const dupPrefix = `${yard.code}::`;

  const heldDuplicates = Object.entries(stepState.duplicateYardIds).flatMap(([k, facts]) =>
    k.startsWith(dupPrefix) ? [[k.slice(dupPrefix.length), facts] as const] : [],
  );

  const quarantinedRealVins =
    realVinConflictPolicy === "quarantine-on-identity-mismatch"
      ? collectQuarantinedRealVins(yard.code, yardEntries, stepState, sharedDetailsUrls)
      : new Map<string, number>();

  let heldDuplicateRows = 0;

  for (const [rawVin, facts] of heldDuplicates) {
    heldDuplicateRows += facts.length;
    const label = VehicleKey.isSynthetic(rawVin) ? "Duplicate yard ID" : "Conflicting real VIN";
    emitWarning?.(
      `${label} "${VehicleKey.parse(rawVin)?.idNorm ?? rawVin}" in yard "${yard.code}" (${facts.length} conflicting rows); holding all matching rows out.`,
    );
  }

  for (const [qVin, count] of quarantinedRealVins) {
    if (stepState.duplicateYardIds[`${dupPrefix}${qVin}`] !== undefined) continue;
    heldDuplicateRows += count;
    emitWarning?.(
      `Conflicting real VIN "${qVin}" in yard "${yard.code}" (${count} conflicting rows); holding all matching rows out.`,
    );
  }

  const byKey = new Map<string, StagedVehicleEntry>();
  const realByStock = new Map<string, CensusVehicle[]>();
  const realVinsInRun = new Set<string>();

  for (const e of yardEntries) {
    const key = `${yard.code}::${e.vehicle.vin}`;

    if (stepState.duplicateYardIds[key] !== undefined) continue;

    if (VehicleKey.isSynthetic(e.vehicle.vin)) {
      const prev = byKey.get(key);
      byKey.set(
        key,
        prev ? { ...prev, vehicle: collapseSyntheticSighting(prev.vehicle, e.vehicle) } : e,
      );
    } else {
      const canonicalKey = vinKey(e.vehicle.vin);

      if (quarantinedRealVins.has(canonicalKey) || realVinsInRun.has(canonicalKey)) continue;

      byKey.set(`${key}::${byKey.size}`, e);
      realVinsInRun.add(canonicalKey);

      const idNorm =
        e.vehicle.stockNumber !== null ? VehicleKey.normalizeYardId(e.vehicle.stockNumber) : null;

      if (idNorm !== null) realByStock.set(idNorm, [...(realByStock.get(idNorm) ?? []), e.vehicle]);
    }
  }

  const priorRealByStock = new Map<string, CensusVehicle[]>();
  const seenPriorReal = new Set<string>();

  for (const pv of priorVehicles) {
    if (!VehicleKey.isRealVin(pv.vin) || validCanonicalVin(pv.vin, pv.year) === null) continue;
    const k = vinKey(pv.vin);

    if (seenPriorReal.has(k)) continue;
    seenPriorReal.add(k);
    const idNorm = pv.stockNumber !== null ? VehicleKey.normalizeYardId(pv.stockNumber) : null;

    if (idNorm !== null)
      priorRealByStock.set(idNorm, [...(priorRealByStock.get(idNorm) ?? []), pv]);
  }

  const priorRealCount = seenPriorReal.size;
  const publishedVins = new Set<string>();
  const publishedEntries: StagedVehicleEntry[] = [];
  const lostVinPriors: { readonly prior: CensusVehicle; readonly partKey: string }[] = [];

  for (const e of byKey.values()) {
    const p = VehicleKey.parse(e.vehicle.vin);

    if (p !== null) {
      const dupOfReal =
        realByStock
          .get(p.idNorm)
          ?.some((r) => r.year === e.vehicle.year && sameMake(r, e.vehicle)) ?? false;

      if (dupOfReal) {
        publishedVins.add(vinKey(e.vehicle.vin));
        continue;
      }

      const priorMatches = (priorRealByStock.get(p.idNorm) ?? []).filter(
        (pv) =>
          !realVinsInRun.has(vinKey(pv.vin)) &&
          pv.year === e.vehicle.year &&
          sameMake(e.vehicle, pv),
      );

      if (priorMatches.length === 1 && priorMatches[0] !== undefined) {
        lostVinPriors.push({ prior: priorMatches[0], partKey: e.partKey });
        continue;
      }
    }

    publishedVins.add(vinKey(e.vehicle.vin));
    publishedEntries.push(e);
  }

  const hold = (r: KeptYardReason, d: string) => kept(r, d, publishedEntries.length);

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
  const unsettledSliceVins = new Set<string>();
  let sliceClaimedExcess = 0;

  const keepPrior = (
    vin: string,
    year: number,
    reason: string,
    source: "unreadable-slice" | "two-list-conflict",
  ): boolean => {
    const c = VehicleKey.isSynthetic(vin)
      ? VehicleKey.parse(vin) !== null
        ? vin
        : null
      : validCanonicalVin(vin, year);

    if (c === null) return false;
    const k = vinKey(c);

    if (publishedVins.has(k) || keptVins.has(k)) return false;
    keptVins.add(k);
    keptVehicles.push({ vin: c, reason, source });

    return true;
  };

  let keptLostVin = 0;
  const lostVinByPart = new Map<string, number>();

  for (const { prior: pv, partKey } of lostVinPriors) {
    if (
      keepPrior(
        pv.vin,
        pv.year,
        `Synthetic row matched live real-VIN prior "${pv.vin}"; preserving prior real VIN.`,
        "two-list-conflict",
      )
    ) {
      keptLostVin += 1;
      const pk = partKey.toLowerCase();
      lostVinByPart.set(pk, (lostVinByPart.get(pk) ?? 0) + 1);
    }
  }

  let keptDupPriors = 0;
  let keptDupLostVin = 0;
  let uncoveredDuplicateRows = 0;

  for (const [rawVin, facts] of heldDuplicates) {
    const count = facts.length;
    let keptForDup = 0;

    for (const pv of priorVehicles)
      if (
        vinKey(pv.vin) === vinKey(rawVin) &&
        keepPrior(
          pv.vin,
          pv.year,
          `Duplicate yard ID conflict (${count} conflicting rows); preserving prior car.`,
          "two-list-conflict",
        )
      )
        keptForDup += 1;

    const parsed = VehicleKey.parse(rawVin);

    if (parsed !== null) {
      for (const pv of priorRealByStock.get(parsed.idNorm) ?? []) {
        if (
          !realVinsInRun.has(vinKey(pv.vin)) &&
          facts.some((f) => factMatchesPrior(f, pv)) &&
          keepPrior(
            pv.vin,
            pv.year,
            `Duplicate yard ID conflict (${count} conflicting rows) matched live real-VIN prior "${pv.vin}"; preserving prior real VIN.`,
            "two-list-conflict",
          )
        ) {
          keptForDup += 1;
          keptDupLostVin += 1;
        }
      }
    }

    keptDupPriors += keptForDup;
    uncoveredDuplicateRows += Math.max(0, count - keptForDup);
  }

  for (const [qVin, count] of quarantinedRealVins) {
    if (stepState.duplicateYardIds[`${dupPrefix}${qVin}`] !== undefined) continue;

    let keptForConflict = 0;

    for (const pv of priorVehicles) {
      if (
        vinKey(pv.vin) === qVin &&
        keepPrior(
          pv.vin,
          pv.year,
          `Conflicting real VIN (${count} conflicting rows); preserving prior car.`,
          "two-list-conflict",
        )
      ) {
        keptForConflict += 1;
      }
    }

    keptDupPriors += keptForConflict;
    uncoveredDuplicateRows += Math.max(0, count - keptForConflict);
  }

  const totalLostVin = keptLostVin + keptDupLostVin;

  if (totalLostVin > 0) {
    emitWarning?.(
      `Yard "${yard.code}": ${totalLostVin} VIN-less row(s) matched live real-VIN prior car(s); keeping prior real VIN(s) instead of emitting synthetic replacements.`,
    );
  }

  for (const item of conflictItems) {
    const itemVinKey = item.vin !== null ? vinKey(item.vin) : null;

    const matched =
      (item.stockNumber.trim().length > 0 ? stockMap.get(norm(item.stockNumber)) : undefined) ??
      (itemVinKey !== null ? priorVehicles.find((pv) => vinKey(pv.vin) === itemVinKey) : undefined);

    if (matched !== undefined)
      keepPrior(matched.vin, matched.year, item.detail, "two-list-conflict");
  }

  let totalsError: string | null = yardParts.some((p) => p.pageTotalFailed)
    ? `${yard.code}: page stated total disagreed with unique vehicles read.`
    : null;

  const readModelKeys = new Set<string>();

  for (const s of sliceParts) {
    if (s.failedOrIncomplete || s.emptyUnconfirmed || s.pageTotalFailed) continue;

    if (s.make !== null && s.model !== null) {
      const k = sliceModelKey(s.make, s.model);

      if (k !== null) readModelKeys.add(k);
    }
  }

  for (const e of publishedEntries) {
    const k = sliceModelKey(e.vehicle.make, e.vehicle.model);

    if (k !== null) readModelKeys.add(k);
  }

  for (const slice of sliceParts) {
    const sliceKey = slice.partKey.toLowerCase();
    const unique = (pubByPart.get(sliceKey) ?? 0) + slice.crossSliceObserved;
    const counted = unique + slice.rejectedOrBadRows + (lostVinByPart.get(sliceKey) ?? 0);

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

    const excludedSet =
      slice.excludeVins !== undefined && slice.excludeVins.length > 0
        ? new Set(slice.excludeVins.map(vinKey))
        : null;

    const rawMatched = matchSlicePrior(
      yard.code,
      slice,
      sliceIndex,
      priorVehicles,
      sharedDetailsUrls,
      readModelKeys,
    );

    const matched =
      excludedSet !== null
        ? rawMatched.filter((pv) => !excludedSet.has(vinKey(pv.vin)))
        : rawMatched;

    if (slice.failedOrIncomplete) {
      if (slice.claimedTotal === null || matched.length < slice.claimedTotal)
        return hold(
          "unreadable-slice-unmatched-prior",
          `Unreadable slice "${slice.partKey}" matched ${matched.length}/${String(slice.claimedTotal)} prior cars.`,
        );

      for (const pv of matched) unsettledSliceVins.add(vinKey(pv.vin));

      if (slice.claimedTotal > matched.length) {
        sliceClaimedExcess += slice.claimedTotal - matched.length;
      }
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

  const sliceUnsettled = unsettledSliceVins.size + sliceClaimedExcess;

  // Exact VIN or exact stock match on a bad row keeps that prior car; nothing else.
  for (const bad of stepState.badRows) {
    if (bad.yardCode !== yard.code) continue;
    const vinTok = bad.vin !== null && bad.vin.trim().length > 0 ? vinKey(bad.vin.trim()) : "";
    const stockTok = norm(bad.stockNumber);

    if (vinTok.length === 0 && stockTok.length === 0) continue;

    for (const pv of priorVehicles) {
      if (
        (vinTok.length > 0 && vinKey(pv.vin) === vinTok) ||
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
    publishedEntries.length +
    heldDuplicateRows +
    keptLostVin +
    waiting +
    totalRejected +
    sliceUnsettled +
    conflictItems.length;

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
  const nonDupConflicts = keptVehicles.length - keptSlices - keptDupPriors - keptLostVin;

  const unsettled =
    Math.max(keptSlices, sliceUnsettled + nonFailedRejected) +
    Math.max(nonDupConflicts, conflictItems.length) +
    keptDupPriors +
    uncoveredDuplicateRows +
    keptLostVin +
    waiting;

  const denom = Math.max(priorCount, totalAccounted);
  const unsettledShareRatio = denom > 0 ? unsettled / denom : unsettled > 0 ? 1 : 0;
  const coverage = publishedEntries.length + keptVehicles.length;

  const confirmedEmpty =
    yardPart.confirmedEmpty &&
    totalRejected === 0 &&
    !yardPart.emptyUnconfirmed &&
    !yardPart.failedOrIncomplete;

  const maxRatioPct = `${Math.round(notReadMaxRatio * 100)}%`;

  if (unsettledShareRatio > notReadMaxRatio)
    return hold(
      activeDisc.length > 0 ? "unsettled-share-cap-exceeded" : "unreadable-slice-cap-exceeded",
      `Not-read share ${(unsettledShareRatio * 100).toFixed(1)}% > ${maxRatioPct}.`,
    );

  if (priorRealCount >= 5 && totalLostVin / priorRealCount > notReadMaxRatio)
    return hold(
      "unreadable-slice-cap-exceeded",
      `Real-VIN loss share ${((totalLostVin / priorRealCount) * 100).toFixed(1)}% (${totalLostVin}/${priorRealCount}) > ${maxRatioPct}.`,
    );

  if (coverage === 0 && !confirmedEmpty)
    return hold("unreadable-opening", `Yard ${yard.code} produced 0 cars without confirmed-empty.`);

  if (totalsError !== null) return hold("claimed-total-mismatch", totalsError);

  if (coverage < yard.initialMinimumCount)
    return hold(
      "below-minimum-floor",
      `Yard ${yard.code} coverage ${coverage} < floor ${yard.initialMinimumCount}.`,
    );

  const churnDetail = detectIdSchemeChurn(yard.code, priorVehicles, publishedEntries);

  if (churnDetail !== null) return hold("id-scheme-churn", churnDetail);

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
  readonly notReadMaxRatio?: number | undefined;
  readonly realVinConflictPolicy?: RealVinConflictPolicy | undefined;
  readonly sharedDetailsUrls?: readonly string[] | undefined;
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
      const list = entriesByYard.get(code);

      if (list === undefined) entriesByYard.set(code, [e]);
      else list.push(e);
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

    const notReadMaxRatio = input.notReadMaxRatio ?? ENGINE_LIMITS.notReadMaxRatio;

    const sharedDetailsUrlSet =
      input.sharedDetailsUrls !== undefined && input.sharedDetailsUrls.length > 0
        ? new Set(input.sharedDetailsUrls.map((u) => u.trim()).filter((u) => u.length > 0))
        : undefined;

    const evaluated = input.yards.map((yard) =>
      evaluateYard(
        yard,
        entriesByYard.get(yard.code) ?? [],
        input.stepState,
        priorByYard?.get(yard.code) ?? [],
        priorCountOf(yard.code),
        sliceIndex,
        notReadMaxRatio,
        input.realVinConflictPolicy,
        sharedDetailsUrlSet,
        input.emitWarning,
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
          if (VehicleKey.isSynthetic(e.vehicle.vin)) continue;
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
        (e) =>
          VehicleKey.isSynthetic(e.vehicle.vin) ||
          !omittedSeen.has(`${res.yard.code}::${e.vehicle.vin.toUpperCase()}`),
      );

      const keptVehicles = res.keptVehicles.filter((k) => {
        if (VehicleKey.isSynthetic(k.vin)) return true;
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
