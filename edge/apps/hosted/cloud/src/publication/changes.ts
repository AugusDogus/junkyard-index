import { Vehicle } from "@junkyard-index/inventory";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { Schema } from "effect";
import { isRetiredMirror } from "../bristol/owners.ts";

import type { CensusSource, CensusYard, CensusVehicle } from "./contracts.ts";

type Source = typeof CensusSource.Type | "alshned";

type PublishingYard = Omit<CensusYard, "source"> & { readonly source: Source };

type Listing = Omit<CensusVehicle, "source"> & { readonly source: Source };

export interface YardSlice {
  readonly vehicles: readonly Listing[];
  readonly observedVins: readonly string[];
  readonly preservedVins?: ReadonlySet<string> | undefined;
  readonly yards: readonly PublishingYard[];
}

export interface YardPublication {
  readonly source: Source;
  readonly code: string;
  readonly keepsOwner: (source: string, missingSince: number | null) => boolean;
}

export const StoredVehicle = Schema.Struct({ ...Vehicle.fields, last_seen_at: Schema.Int });

export const Departure = Schema.Struct({
  vin: Schema.String,
  first_seen_at: Schema.Int,
  first_sighting: Vehicle.fields.first_sighting,
});

export const SyntheticDeparture = Schema.Struct({
  ...Departure.fields,
  year: Schema.Int,
  make: Schema.String,
  available_date: Schema.NullOr(Schema.String),
  departed_at: Schema.Int,
});

type Stored = typeof StoredVehicle.Type;

const dateMovedForward = (prev: string | null, next: string | null) =>
  Boolean(prev?.trim() && next?.trim() && Date.parse(next) > Date.parse(prev));

function publishedListing(
  vehicle: Listing,
  original: Stored | undefined,
  indexVersion: number,
  decodes: ReadonlyMap<string, typeof VinDecode.Type | null>,
) {
  const identity = PublishedVehicle.resolve(vehicle, {
    indexVersion,
    decodes,
    storedSourceMake: original?.source_make ?? null,
  });

  return {
    vin: vehicle.vin,
    source: vehicle.source,
    year: vehicle.year,
    make: identity.make,
    model: identity.model,
    source_make: identity.sourceMake,
    source_model: identity.sourceModel,
    color: vehicle.color,
    stock_number: vehicle.stockNumber,
    image_url: vehicle.imageUrl,
    available_date: vehicle.availableDate,
    location_code: vehicle.locationCode,
    location_name: identity.locationName,
    location_city: vehicle.locationCity,
    state: vehicle.state,
    state_abbr: vehicle.stateAbbr,
    lat: vehicle.lat,
    lng: vehicle.lng,
    section: vehicle.section,
    row: vehicle.row,
    space: vehicle.space,
    details_url: vehicle.detailsUrl,
    parts_url: vehicle.partsUrl,
    prices_url: vehicle.pricesUrl,
    engine: identity.engine,
    trim: identity.trim,
    transmission: identity.transmission,
    drive_type: identity.driveType,
  };
}

function listingChanged(listing: ReturnType<typeof publishedListing>, old: Stored) {
  const { lat, lng, ...exact } = listing;
  const prior: Readonly<Record<string, string | number | null>> = old;

  return (
    Math.abs(lat - old.lat) > 1e-9 ||
    Math.abs(lng - old.lng) > 1e-9 ||
    old.missing_since_at !== null ||
    (old.missing_run_count ?? 0) !== 0 ||
    Object.entries(exact).some(([key, value]) => prior[key] !== value)
  );
}

type Prior = {
  readonly existing: readonly Stored[];
  readonly recentDepartures: readonly (typeof Departure.Type)[];
  readonly syntheticDepartures?: readonly (typeof SyntheticDeparture.Type)[] | undefined;
  readonly approvedPromotions?: ReadonlyMap<string, Stored> | undefined;
  readonly decodes: ReadonlyMap<string, typeof VinDecode.Type | null>;
  readonly indexVersion: number;
  readonly baselined: boolean;
};

const RETURN_WINDOW_MS = 30 * 86_400_000;
const CANONICAL_MODERN_VIN = /^[A-HJ-NPR-Z0-9]{17}$/u;
const CANONICAL_PRE_1981_VIN = /^[A-Z0-9]{5,16}$/u;
const REPEATED_CHAR = /^(.)\1+$/u;
const PLACEHOLDER_STOCK_RE = /^(?:unknown|none|other|null|n\s*\/?\s*a|tbd|0+|-+)$/iu;

function canonicalInventoryVin(raw: string, year: number): string | null {
  const vin = raw.trim().toUpperCase();

  if (REPEATED_CHAR.test(vin)) return null;

  if (CANONICAL_MODERN_VIN.test(vin)) return vin;

  return Number.isInteger(year) &&
    year >= 1886 &&
    year < 1981 &&
    CANONICAL_PRE_1981_VIN.test(vin) &&
    /\d/u.test(vin)
    ? vin
    : null;
}

export const isCanonicalUppercaseVin = (vin: string, year: number) =>
  canonicalInventoryVin(vin, year) === vin;

export function normalizeCaseBStock(raw: string | null): string | null {
  if (raw === null) return null;
  const collapsed = raw.trim().replace(/\s+/gu, " ");

  if (!collapsed || PLACEHOLDER_STOCK_RE.test(collapsed)) return null;

  return VehicleKey.normalizeYardId(collapsed);
}

export function normalizeRawStockForSql(raw: string | null): string | null {
  if (raw === null) return null;
  const collapsed = raw.trim().replace(/\s+/gu, " ");

  if (!collapsed || PLACEHOLDER_STOCK_RE.test(collapsed)) return null;

  return collapsed.replace(/[a-z]/gu, (char) => char.toUpperCase());
}

const sameIdentity = (
  year: number,
  make: string,
  prev: { readonly year: number; readonly make: string; readonly source_make?: string | null },
) => {
  if (year !== prev.year) return false;
  const target = normalizeCanonicalMake(make);

  return (
    target === normalizeCanonicalMake(prev.make) ||
    (prev.source_make !== undefined &&
      prev.source_make !== null &&
      target === normalizeCanonicalMake(prev.source_make))
  );
};

const matchesVehicleIdentity = (
  v: Listing,
  decodedMake: string,
  prev: { readonly year: number; readonly make: string; readonly source_make?: string | null },
) =>
  sameIdentity(v.year, decodedMake, prev) ||
  sameIdentity(v.year, v.make, prev) ||
  (v.sourceMake !== undefined && v.sourceMake !== null && sameIdentity(v.year, v.sourceMake, prev));

const parseScoped = (vin: string, scope: Pick<YardPublication, "source" | "code">) => {
  const p = VehicleKey.parse(vin);

  return p?.source === scope.source && p.yard === scope.code ? p : null;
};

export function selectPromotions(
  vehicles: readonly Listing[],
  existing: readonly Stored[],
  scope: Pick<YardPublication, "source" | "code">,
  indexVersion: number,
  decodes: ReadonlyMap<string, typeof VinDecode.Type | null>,
  claimed?: ReadonlySet<string>,
  observedVins?: ReadonlySet<string>,
  blockedCaseBStocks?: ReadonlySet<string>,
): Map<string, Stored> {
  const topGen = new Map<string, { readonly gen: number; readonly row: Stored }>();
  const liveSyntheticById = new Map<string, Stored[]>();
  const liveByUpperVin = new Map<string, Stored[]>();
  const liveNonCanonicalByStock = new Map<string, Stored[]>();
  const livePriorStockCounts = new Map<string, number>();
  const yardNonSyntheticVins = new Set<string>();

  for (const row of existing) {
    if (row.source !== scope.source || row.location_code !== scope.code) continue;

    if (row.missing_since_at === null) {
      const stockKey = normalizeCaseBStock(row.stock_number);

      if (stockKey !== null)
        livePriorStockCounts.set(stockKey, (livePriorStockCounts.get(stockKey) ?? 0) + 1);
    }

    const p = parseScoped(row.vin, scope);

    if (p) {
      if (p.gen > (topGen.get(p.idNorm)?.gen ?? 0)) topGen.set(p.idNorm, { gen: p.gen, row });

      if (row.missing_since_at === null)
        liveSyntheticById.set(p.idNorm, [...(liveSyntheticById.get(p.idNorm) ?? []), row]);
      continue;
    }

    if (VehicleKey.isSynthetic(row.vin)) continue;
    yardNonSyntheticVins.add(row.vin);

    if (row.missing_since_at !== null) continue;
    const canonical = canonicalInventoryVin(row.vin, row.year);

    // Never rekey an already-valid uppercase canonical 17-char or pre-1981 inventory VIN.
    if (canonical === row.vin) continue;

    const upper = row.vin.trim().toUpperCase();
    liveByUpperVin.set(upper, [...(liveByUpperVin.get(upper) ?? []), row]);

    // Mixed-case valid inventory VINs may only normalize via exact case-insensitive VIN match.
    if (canonical !== null) continue;

    const stockNorm = normalizeCaseBStock(row.stock_number);

    if (stockNorm !== null)
      liveNonCanonicalByStock.set(stockNorm, [
        ...(liveNonCanonicalByStock.get(stockNorm) ?? []),
        row,
      ]);
  }

  if (!liveSyntheticById.size && !liveByUpperVin.size && !liveNonCanonicalByStock.size)
    return new Map();

  const incomingCaseBStockCounts = new Map<string, number>();

  for (const v of vehicles) {
    const stockKey = normalizeCaseBStock(v.stockNumber);

    if (stockKey !== null)
      incomingCaseBStockCounts.set(stockKey, (incomingCaseBStockCounts.get(stockKey) ?? 0) + 1);
  }

  const blocked = new Set(claimed);

  if (observedVins !== undefined) for (const vin of observedVins) blocked.add(vin);
  const ownedIncoming = new Set<string>();

  if (claimed === undefined) {
    for (const v of vehicles) {
      if (yardNonSyntheticVins.has(v.vin)) {
        blocked.add(v.vin);
        ownedIncoming.add(v.vin);
        continue;
      }

      const p = parseScoped(v.vin, scope);
      const top = p ? topGen.get(p.idNorm)?.row : undefined;

      if (
        top &&
        sameIdentity(v.year, v.sourceMake ?? v.make, top) &&
        !(top.missing_since_at !== null && dateMovedForward(top.available_date, v.availableDate))
      ) {
        ownedIncoming.add(v.vin);

        if (top.missing_since_at === null) blocked.add(top.vin);
      }
    }
  }

  const claimByOld = new Map<string, readonly [string, Stored] | null>();

  const recordClaim = (incomingVin: string, candidate: Stored) => {
    claimByOld.set(candidate.vin, claimByOld.has(candidate.vin) ? null : [incomingVin, candidate]);
  };

  for (const v of vehicles) {
    if (ownedIncoming.has(v.vin)) continue;

    const isCanonicalTarget = isCanonicalUppercaseVin(v.vin, v.year);
    const isScopedSyntheticTarget = parseScoped(v.vin, scope) !== null;

    if (isCanonicalTarget) {
      const upperCandidates = liveByUpperVin.get(v.vin);

      if (upperCandidates?.length) {
        if (
          upperCandidates.length === 1 &&
          upperCandidates[0] &&
          !blocked.has(upperCandidates[0].vin)
        )
          recordClaim(v.vin, upperCandidates[0]);
        continue;
      }
    }

    const yardIdNorm = v.stockNumber !== null ? VehicleKey.normalizeYardId(v.stockNumber) : null;

    if (yardIdNorm === null) continue;

    const syntheticCandidates = VehicleKey.isRealVin(v.vin)
      ? (liveSyntheticById.get(yardIdNorm) ?? [])
      : [];

    const caseBStock =
      isCanonicalTarget || isScopedSyntheticTarget ? normalizeCaseBStock(v.stockNumber) : null;

    const eligibleCaseB =
      caseBStock !== null &&
      !blockedCaseBStocks?.has(caseBStock) &&
      livePriorStockCounts.get(caseBStock) === 1 &&
      incomingCaseBStockCounts.get(caseBStock) === 1;

    const nonCanonicalCandidates = eligibleCaseB
      ? (liveNonCanonicalByStock.get(caseBStock) ?? [])
      : [];

    if (!syntheticCandidates.length && !nonCanonicalCandidates.length) continue;

    const decodedMake = publishedListing(v, undefined, indexVersion, decodes).make;

    // Preserve existing ~nv1: -> real VIN promotion priority when a single live synthetic row matches.
    if (syntheticCandidates.length > 0) {
      const syntheticMatches = syntheticCandidates.filter(
        (c) => !blocked.has(c.vin) && matchesVehicleIdentity(v, decodedMake, c),
      );

      if (syntheticMatches.length === 1 && syntheticMatches[0]) {
        recordClaim(v.vin, syntheticMatches[0]);
        continue;
      }

      if (syntheticMatches.length > 1) continue;
    }

    const matches = nonCanonicalCandidates.filter(
      (c) => !blocked.has(c.vin) && matchesVehicleIdentity(v, decodedMake, c),
    );

    if (matches.length === 1 && matches[0]) recordClaim(v.vin, matches[0]);
  }

  return new Map([...claimByOld.values()].flatMap((c) => (c ? [c] : [])));
}

export function planYardChanges(
  closed: YardSlice,
  claim: number,
  prior: Prior,
  scope: YardPublication,
) {
  const listedVins = new Set(closed.vehicles.map((v) => v.vin));

  for (const vin of closed.observedVins)
    if (VehicleKey.isSynthetic(vin) && !listedVins.has(vin))
      throw new Error(`Observed-only synthetic key "${vin}" is not supported in planYardChanges.`);

  const owners = new Map(prior.existing.map((row) => [row.vin, row]));
  const departures = new Map(prior.recentDepartures.map((row) => [row.vin, row]));
  const familyExisting = new Map<string, { readonly gen: number; readonly row: Stored }>();

  const familyDepartures = new Map<
    string,
    { readonly gen: number; readonly row: typeof SyntheticDeparture.Type }
  >();

  for (const row of prior.existing) {
    const p =
      row.source === scope.source && row.location_code === scope.code
        ? parseScoped(row.vin, scope)
        : null;

    if (p && p.gen > (familyExisting.get(p.idNorm)?.gen ?? 0))
      familyExisting.set(p.idNorm, { gen: p.gen, row });
  }

  for (const dep of prior.syntheticDepartures ?? []) {
    const p = parseScoped(dep.vin, scope);
    const prev = p ? familyDepartures.get(p.idNorm) : undefined;

    if (
      p &&
      (!prev || p.gen > prev.gen || (p.gen === prev.gen && dep.departed_at > prev.row.departed_at))
    )
      familyDepartures.set(p.idNorm, { gen: p.gen, row: dep });
  }

  const resolvedObserved = new Set(closed.observedVins);
  const claimedSyntheticVins = new Set<string>();

  const syntheticPlan = new Map<
    string,
    {
      readonly vin: string;
      readonly owner?: Stored;
      readonly departure?: typeof SyntheticDeparture.Type;
    }
  >();

  for (const v of closed.vehicles) {
    const p = parseScoped(v.vin, scope);

    if (!p) continue;
    const topEx = familyExisting.get(p.idNorm);
    const topDep = familyDepartures.get(p.idNorm);

    const bump = () =>
      VehicleKey.withGeneration(v.vin, Math.max(topEx?.gen ?? 0, topDep?.gen ?? 0) + 1) ?? v.vin;

    const make = v.sourceMake ?? v.make;

    const entry =
      topEx && (!topDep || topEx.gen >= topDep.gen)
        ? sameIdentity(v.year, make, topEx.row) &&
          !(
            topEx.row.missing_since_at !== null &&
            dateMovedForward(topEx.row.available_date, v.availableDate)
          )
          ? { vin: topEx.row.vin, owner: topEx.row }
          : { vin: bump() }
        : topDep
          ? topDep.row.departed_at >= claim - RETURN_WINDOW_MS &&
            sameIdentity(v.year, make, topDep.row) &&
            !dateMovedForward(topDep.row.available_date, v.availableDate)
            ? { vin: topDep.row.vin, departure: topDep.row }
            : { vin: bump() }
          : { vin: v.vin };

    if (entry.vin !== v.vin) {
      resolvedObserved.delete(v.vin);
      resolvedObserved.add(entry.vin);
    }

    claimedSyntheticVins.add(entry.vin);
    syntheticPlan.set(v.vin, entry);
  }

  const promotionsByIncomingVin = new Map<string, Stored>();
  const promoted: { readonly from_vin: string; readonly to_vin: string }[] = [];
  const promotedFrom = new Set<string>();
  const deferredPromotedFrom = new Set<string>();

  const incomingStockCounts = new Map<string, number>();

  for (const v of closed.vehicles) {
    const stockKey = normalizeCaseBStock(v.stockNumber);

    if (stockKey !== null)
      incomingStockCounts.set(stockKey, (incomingStockCounts.get(stockKey) ?? 0) + 1);
  }

  const collidingIncomingStocks = new Set(
    [...incomingStockCounts.entries()].flatMap(([stock, count]) => (count > 1 ? [stock] : [])),
  );

  const candidatePromotions =
    prior.approvedPromotions ??
    selectPromotions(
      closed.vehicles.filter(
        (v) => !owners.has(v.vin) && syntheticPlan.get(v.vin)?.owner === undefined,
      ),
      prior.existing,
      scope,
      prior.indexVersion,
      prior.decodes,
      claimedSyntheticVins,
      resolvedObserved,
      collidingIncomingStocks,
    );

  for (const [incomingVin, old] of candidatePromotions) {
    if (!listedVins.has(incomingVin)) {
      if (prior.approvedPromotions !== undefined) deferredPromotedFrom.add(old.vin);
      continue;
    }

    const resolved = syntheticPlan.get(incomingVin);

    if (resolved?.owner !== undefined) continue;
    const targetVin = resolved?.vin ?? incomingVin;

    if (owners.has(targetVin)) continue;
    promotionsByIncomingVin.set(incomingVin, old);
    promoted.push({ from_vin: old.vin, to_vin: targetVin });
    promotedFrom.add(old.vin);
  }

  const upserts: Stored[] = [];
  const changed = new Set<string>();
  const withdrawals = new Set<string>();

  for (const vehicle of closed.vehicles) {
    const resolved = syntheticPlan.get(vehicle.vin);
    const targetVin = resolved?.vin ?? vehicle.vin;
    const promotedOld = promotionsByIncomingVin.get(vehicle.vin);
    const owner = resolved !== undefined ? resolved.owner : owners.get(vehicle.vin);

    if (owner && scope.keepsOwner(owner.source, owner.missing_since_at)) continue;

    const listing = publishedListing(
      targetVin === vehicle.vin ? vehicle : { ...vehicle, vin: targetVin },
      owner ?? promotedOld,
      prior.indexVersion,
      prior.decodes,
    );

    if (owner && !listingChanged(listing, owner)) continue;

    const departure =
      promotedOld || owner
        ? undefined
        : resolved !== undefined
          ? resolved.departure
          : departures.get(vehicle.vin);

    const carried = promotedOld ?? owner;

    upserts.push({
      ...listing,
      first_seen_at: carried?.first_seen_at ?? departure?.first_seen_at ?? claim,
      first_sighting:
        carried?.first_sighting ??
        departure?.first_sighting ??
        (prior.baselined ? "arrival" : "yard_backfill"),
      observed_arrival_at: carried
        ? carried.observed_arrival_at
        : !departure &&
            prior.baselined &&
            (vehicle.availableDate === null || !Number.isFinite(Date.parse(vehicle.availableDate)))
          ? claim
          : null,
      last_seen_at: claim,
      missing_since_at: null,
      missing_run_count: 0,
    });
    changed.add(targetVin);

    if (!owner || owner.missing_since_at !== null) withdrawals.add(targetVin);
  }

  const heartbeat: string[] = [],
    kept: string[] = [],
    restored: string[] = [],
    missing: string[] = [],
    deleted: string[] = [],
    retiredMirrors: string[] = [];

  for (const old of prior.existing) {
    if (changed.has(old.vin) || promotedFrom.has(old.vin) || deferredPromotedFrom.has(old.vin))
      continue;

    if (resolvedObserved.has(old.vin)) {
      if (isRetiredMirror(old.source, old.location_code)) {
        retiredMirrors.push(old.vin);
        changed.add(old.vin);
      } else {
        heartbeat.push(old.vin);

        if (old.missing_since_at !== null || (old.missing_run_count ?? 0) !== 0) {
          restored.push(old.vin);
          changed.add(old.vin);
          withdrawals.add(old.vin);
        }
      }
    } else if (old.source === scope.source && old.location_code === scope.code) {
      if (closed.preservedVins?.has(old.vin) && old.missing_since_at === null) {
        kept.push(old.vin);
        continue;
      }

      if (old.missing_since_at !== null && old.missing_since_at <= claim - 3 * 86400000)
        deleted.push(old.vin);
      else missing.push(old.vin);
      changed.add(old.vin);
    }
  }

  return {
    upserts,
    promoted,
    deferredPromotedFrom,
    heartbeat,
    kept,
    restored,
    missing,
    deleted,
    retiredMirrors,
    changed,
    withdrawals,
  };
}
