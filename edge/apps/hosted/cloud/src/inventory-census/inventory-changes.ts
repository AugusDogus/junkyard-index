import type { runBristolCensus } from "@junkyard-index/crawlers/bristol-census";
import type { runChaseCensus } from "@junkyard-index/crawlers/chasencars-census";
import { Vehicle } from "@junkyard-index/inventory";
import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { type Effect, Schema } from "effect";
import { isRetiredMirror, keepsVin } from "./owners.ts";

type Census = Effect.Success<ReturnType<typeof runBristolCensus | typeof runChaseCensus>>;

export type ClosedCensus = {
  readonly vehicles: ReadonlyArray<Census["vehicles"][number]>;
  readonly observedVins: ReadonlyArray<string>;
  readonly yards: ReadonlyArray<Census["yards"][number]>;
};

export const StoredVehicle = Schema.Struct({ ...Vehicle.fields, last_seen_at: Schema.Int });

export const Departure = Schema.Struct({
  vin: Schema.String,
  first_seen_at: Schema.Int,
  first_sighting: Vehicle.fields.first_sighting,
});

type Stored = typeof StoredVehicle.Type;

function publishedListing(
  vehicle: ClosedCensus["vehicles"][number],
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
    transmission: vehicle.transmission,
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
  readonly decodes: ReadonlyMap<string, typeof VinDecode.Type | null>;
  readonly indexVersion: number;
  readonly baselined: boolean;
};

export function planInventoryChanges(
  closed: ClosedCensus,
  yard: Census["yards"][number],
  claim: number,
  prior: Prior,
) {
  const owners = new Map(prior.existing.map((row) => [row.vin, row]));
  const departures = new Map(prior.recentDepartures.map((row) => [row.vin, row]));
  const upserts: Stored[] = [];
  const changed = new Set<string>();
  const withdrawals = new Set<string>();

  for (const vehicle of closed.vehicles) {
    const owner = owners.get(vehicle.vin);

    if (owner && keepsVin(yard.source, owner.source, owner.missing_since_at)) continue;
    const listing = publishedListing(vehicle, owner, prior.indexVersion, prior.decodes);

    if (owner && !listingChanged(listing, owner)) continue;
    const departure = owner ? undefined : departures.get(vehicle.vin);
    upserts.push({
      ...listing,
      first_seen_at: owner?.first_seen_at ?? departure?.first_seen_at ?? claim,
      first_sighting:
        owner?.first_sighting ??
        departure?.first_sighting ??
        (prior.baselined ? "arrival" : "yard_backfill"),
      observed_arrival_at: owner
        ? owner.observed_arrival_at
        : !departure && prior.baselined
          ? claim
          : null,
      last_seen_at: claim,
      missing_since_at: null,
      missing_run_count: 0,
    });
    changed.add(vehicle.vin);

    if (!owner || owner.missing_since_at !== null) withdrawals.add(vehicle.vin);
  }

  const observed = new Set(closed.observedVins);

  const heartbeat: string[] = [],
    restored: string[] = [],
    missing: string[] = [],
    deleted: string[] = [],
    retiredMirrors: string[] = [];

  for (const old of prior.existing) {
    if (changed.has(old.vin)) continue;

    if (observed.has(old.vin)) {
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
    } else if (old.source === yard.source && old.location_code === yard.code) {
      if (old.missing_since_at !== null && old.missing_since_at <= claim - 3 * 86400000)
        deleted.push(old.vin);
      else missing.push(old.vin);
      changed.add(old.vin);
    }
  }

  return { upserts, heartbeat, restored, missing, deleted, retiredMirrors, changed, withdrawals };
}
