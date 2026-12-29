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

const sameIdentity = (
  year: number,
  make: string,
  prev: { readonly year: number; readonly make: string },
) => year === prev.year && normalizeCanonicalMake(make) === normalizeCanonicalMake(prev.make);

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
): Map<string, Stored> {
  const topGen = new Map<string, { readonly gen: number; readonly row: Stored }>();
  const liveById = new Map<string, Stored[]>();

  for (const row of existing) {
    const p =
      row.source === scope.source && row.location_code === scope.code
        ? parseScoped(row.vin, scope)
        : null;

    if (!p) continue;

    if (p.gen > (topGen.get(p.idNorm)?.gen ?? 0)) topGen.set(p.idNorm, { gen: p.gen, row });

    if (row.missing_since_at === null)
      liveById.set(p.idNorm, [...(liveById.get(p.idNorm) ?? []), row]);
  }

  if (!liveById.size) return new Map();
  const blocked = new Set(claimed);

  if (claimed === undefined)
    for (const v of vehicles) {
      const p = parseScoped(v.vin, scope);
      const top = p ? topGen.get(p.idNorm)?.row : undefined;

      if (top && top.missing_since_at === null && sameIdentity(v.year, v.sourceMake ?? v.make, top))
        blocked.add(top.vin);
    }

  const claimByOld = new Map<string, readonly [string, Stored] | null>();

  for (const v of vehicles) {
    const idNorm =
      VehicleKey.isRealVin(v.vin) && v.stockNumber !== null
        ? VehicleKey.normalizeYardId(v.stockNumber)
        : null;

    const candidates = idNorm !== null ? liveById.get(idNorm) : undefined;

    if (!candidates?.length) continue;
    const decodedMake = publishedListing(v, undefined, indexVersion, decodes).make;

    const matches = candidates.filter(
      (c) =>
        !blocked.has(c.vin) &&
        (sameIdentity(v.year, decodedMake, c) || sameIdentity(v.year, v.sourceMake ?? v.make, c)),
    );

    if (matches.length === 1 && matches[0])
      claimByOld.set(matches[0].vin, claimByOld.has(matches[0].vin) ? null : [v.vin, matches[0]]);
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

  const promotionsByRealVin = new Map<string, Stored>();
  const promoted: { readonly from_vin: string; readonly to_vin: string }[] = [];
  const promotedFrom = new Set<string>();

  for (const [to_vin, old] of prior.approvedPromotions ??
    selectPromotions(
      closed.vehicles.filter((v) => !owners.has(v.vin)),
      prior.existing,
      scope,
      prior.indexVersion,
      prior.decodes,
      claimedSyntheticVins,
    )) {
    if (!listedVins.has(to_vin) || owners.has(to_vin)) continue;
    promotionsByRealVin.set(to_vin, old);
    promoted.push({ from_vin: old.vin, to_vin });
    promotedFrom.add(old.vin);
  }

  const upserts: Stored[] = [];
  const changed = new Set<string>();
  const withdrawals = new Set<string>();

  for (const vehicle of closed.vehicles) {
    const resolved = syntheticPlan.get(vehicle.vin);
    const targetVin = resolved?.vin ?? vehicle.vin;
    const promotedOld = promotionsByRealVin.get(vehicle.vin);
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
    if (changed.has(old.vin) || promotedFrom.has(old.vin)) continue;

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
