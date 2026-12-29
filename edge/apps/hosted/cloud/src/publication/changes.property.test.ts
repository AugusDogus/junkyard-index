import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { isRetiredMirror } from "../bristol/owners.ts";
import {
  planYardChanges,
  type Departure,
  type StoredVehicle,
  type YardPublication,
  type YardSlice,
} from "./changes.ts";

type Stored = typeof StoredVehicle.Type;

type Dep = typeof Departure.Type;

/**
 * Exact pre-no-VIN (`#1314` / `origin/main`) `planYardChanges` reference.
 * Any input whose prior rows are canonical uppercase inventory VINs (17-char or pre-1981)
 * with zero synthetic `~nv1:` keys must produce a byte-for-byte identical plan.
 */
function baselinePlanYardChanges(
  closed: YardSlice,
  claim: number,
  prior: {
    readonly existing: readonly Stored[];
    readonly recentDepartures: readonly Dep[];
    readonly decodes: ReadonlyMap<string, typeof VinDecode.Type | null>;
    readonly indexVersion: number;
    readonly baselined: boolean;
  },
  scope: YardPublication,
) {
  const owners = new Map(prior.existing.map((row) => [row.vin, row]));
  const departures = new Map(prior.recentDepartures.map((row) => [row.vin, row]));
  const upserts: Stored[] = [];
  const changed = new Set<string>();
  const withdrawals = new Set<string>();

  for (const vehicle of closed.vehicles) {
    const owner = owners.get(vehicle.vin);

    if (owner && scope.keepsOwner(owner.source, owner.missing_since_at)) continue;

    const identity = PublishedVehicle.resolve(vehicle, {
      indexVersion: prior.indexVersion,
      decodes: prior.decodes,
      storedSourceMake: owner?.source_make ?? null,
    });

    const listing = {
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

    const { lat, lng, ...exact } = listing;

    const priorRecord: Readonly<Record<string, string | number | null>> | undefined = owner;

    const listingChanged =
      owner === undefined ||
      Math.abs(lat - owner.lat) > 1e-9 ||
      Math.abs(lng - owner.lng) > 1e-9 ||
      owner.missing_since_at !== null ||
      (owner.missing_run_count ?? 0) !== 0 ||
      Object.entries(exact).some(([key, value]) => priorRecord?.[key] !== value);

    if (owner && !listingChanged) continue;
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
        : !departure &&
            prior.baselined &&
            (vehicle.availableDate === null || !Number.isFinite(Date.parse(vehicle.availableDate)))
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
  const heartbeat: string[] = [];
  const restored: string[] = [];
  const missing: string[] = [];
  const deleted: string[] = [];
  const retiredMirrors: string[] = [];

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
    } else if (old.source === scope.source && old.location_code === scope.code) {
      if (closed.preservedVins?.has(old.vin) && old.missing_since_at === null) continue;

      if (old.missing_since_at !== null && old.missing_since_at <= claim - 3 * 86_400_000)
        deleted.push(old.vin);
      else missing.push(old.vin);
      changed.add(old.vin);
    }
  }

  return {
    upserts,
    heartbeat,
    restored,
    missing,
    deleted,
    retiredMirrors,
    changed,
    withdrawals,
  };
}

const CLAIM_MS = Date.parse("2026-12-28T12:00:00Z");
const DAY_MS = 86_400_000;

const VIN_POOL = [
  "1HGCM82633A004352",
  "2T1BURHE0JC000001",
  "1FA6P8CF5H5200002",
  "3GNAXUEV5JL000003",
  "5YJ3E1EA7JF000004",
  "1C6RR7LT0JS000001",
  "3R67F100001",
  "1HGCM82633A00435",
  "WBA3B1C50DF000005",
] as const;

const STOCK_POOL = [null, "", "F31456", "000000026776", "STK00007", "26-286-3"] as const;
const MAKES = ["Ford", "HONDA", "Toyota", "CHEVY", "Dodge"] as const;
const MODELS = ["Civic", "4 RUNNER", "4Runner", "CAMERY", "CAMRY", "F-150", "1500"] as const;
const DATES = [null, "2026-12-01", "2026-12-20", "2026-12-28"] as const;

const DODGE_RAM_DECODE: typeof VinDecode.Type = {
  make: "RAM",
  model: "1500",
  year: 2018,
  trim: "Big Horn",
};

const scenarioGen = gen.record({
  baselined: gen.bool(),
  indexVersion: gen.constantFrom(1, 12),
  keepsForeignOwner: gen.bool(),
  useDecodeMap: gen.bool(),
  existingFlags: gen.array(
    gen.record({
      present: gen.bool(),
      foreignOwner: gen.bool(),
      missingDaysAgo: gen.option(gen.constantFrom(0, 1, 3, 5)),
      year: gen.constantFrom(1975, 2013, 2018),
      make: gen.constantFrom(...MAKES),
      model: gen.constantFrom(...MODELS),
      stock: gen.constantFrom(...STOCK_POOL),
      availableDate: gen.constantFrom(...DATES),
      sighting: gen.constantFrom("arrival" as const, "yard_backfill" as const),
    }),
    { minLength: VIN_POOL.length, maxLength: VIN_POOL.length },
  ),
  incomingFlags: gen.array(
    gen.record({
      listed: gen.bool(),
      observedOnly: gen.bool(),
      preserved: gen.bool(),
      hasDeparture: gen.bool(),
      year: gen.constantFrom(1975, 2013, 2018),
      make: gen.constantFrom(...MAKES),
      model: gen.constantFrom(...MODELS),
      stock: gen.constantFrom(...STOCK_POOL),
      availableDate: gen.constantFrom(...DATES),
      color: gen.constantFrom(null, "Blue", "Red"),
      row: gen.constantFrom(null, "A1", "B2"),
    }),
    { minLength: VIN_POOL.length, maxLength: VIN_POOL.length },
  ),
});

function serializePlan(plan: ReturnType<typeof baselinePlanYardChanges>) {
  return JSON.stringify({
    upserts: plan.upserts,
    heartbeat: plan.heartbeat,
    restored: plan.restored,
    missing: plan.missing,
    deleted: plan.deleted,
    retiredMirrors: plan.retiredMirrors,
    changed: [...plan.changed],
    withdrawals: [...plan.withdrawals],
  });
}

propTest(
  "canonical uppercase vin-only inputs (17-char and pre-1981) with zero ~nv1: keys produce byte-for-byte identical planYardChanges output vs #1314 baseline",
  property(scenarioGen, (s) => {
    const existing: Stored[] = [];
    const vehicles: YardSlice["vehicles"][number][] = [];
    const observedVins: string[] = [];
    const preservedVins = new Set<string>();
    const recentDepartures: Dep[] = [];

    for (let i = 0; i < VIN_POOL.length; i += 1) {
      const vin = VIN_POOL[i];
      const ef = s.existingFlags[i];
      const inf = s.incomingFlags[i];

      if (vin === undefined || ef === undefined || inf === undefined) continue;
      // Short serials in VIN_POOL are canonical only for pre-1981 vehicles.
      const existingYear = vin.length === 17 ? ef.year : 1975;
      const incomingYear = vin.length === 17 ? inf.year : 1975;

      if (ef.present) {
        const missingSince =
          ef.missingDaysAgo !== null ? CLAIM_MS - ef.missingDaysAgo * DAY_MS : null;

        existing.push({
          vin,
          source: ef.foreignOwner ? "row52" : "calton",
          year: existingYear,
          make: ef.make,
          model: ef.model,
          source_make: ef.make,
          source_model: ef.model,
          color: "Silver",
          stock_number: ef.stock,
          image_url: null,
          available_date: ef.availableDate,
          location_code: "yard-1",
          location_name: "Yard One",
          location_city: "Austin",
          state: "Texas",
          state_abbr: "TX",
          lat: 30.26,
          lng: -97.74,
          section: null,
          row: "A1",
          space: null,
          details_url: null,
          parts_url: null,
          prices_url: null,
          engine: null,
          trim: null,
          transmission: null,
          drive_type: null,
          first_seen_at: CLAIM_MS - 10 * DAY_MS,
          last_seen_at: CLAIM_MS - DAY_MS,
          first_sighting: ef.sighting,
          missing_since_at: missingSince,
          missing_run_count: missingSince !== null ? 1 : 0,
          observed_arrival_at: CLAIM_MS - 10 * DAY_MS,
        });
      }

      if (inf.preserved) preservedVins.add(vin);

      if (inf.hasDeparture) {
        recentDepartures.push({
          vin,
          first_seen_at: CLAIM_MS - 15 * DAY_MS,
          first_sighting: "arrival",
        });
      }

      if (inf.listed) {
        vehicles.push({
          source: "calton",
          vin,
          year: incomingYear,
          make: inf.make,
          model: inf.model,
          color: inf.color,
          stockNumber: inf.stock,
          imageUrl: null,
          availableDate: inf.availableDate,
          locationCode: "yard-1",
          locationName: "Yard One",
          locationCity: "Austin",
          state: "Texas",
          stateAbbr: "TX",
          lat: 30.26,
          lng: -97.74,
          section: null,
          row: inf.row,
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
        observedVins.push(vin);
      } else if (inf.observedOnly) {
        observedVins.push(vin);
      }
    }

    const closed: YardSlice = {
      yards: [
        {
          source: "calton",
          code: "yard-1",
          name: "Yard One",
          operator: "Op",
          address: null,
          city: "Austin",
          state: "TX",
          postalCode: null,
          lat: 30.26,
          lng: -97.74,
          websiteUrl: null,
          phone: null,
          email: null,
        },
      ],
      vehicles,
      observedVins,
      preservedVins,
    };

    const scope: YardPublication = {
      source: "calton",
      code: "yard-1",
      keepsOwner: (oldSource, missingSince) =>
        s.keepsForeignOwner && oldSource === "row52" && missingSince === null,
    };

    const decodes = new Map<string, typeof VinDecode.Type | null>();

    if (s.useDecodeMap) {
      const dodgeRamPattern = PublishedVehicle.pattern("1C6RR7LT0JS000001", 2018);

      if (dodgeRamPattern !== null) decodes.set(dodgeRamPattern, DODGE_RAM_DECODE);
    }

    const prior = {
      existing,
      recentDepartures,
      decodes,
      indexVersion: s.indexVersion,
      baselined: s.baselined,
    };

    const actual = planYardChanges(closed, CLAIM_MS, prior, scope);
    const expected = baselinePlanYardChanges(closed, CLAIM_MS, prior, scope);

    expect(actual.promoted).toEqual([]);
    expect(serializePlan(actual)).toBe(serializePlan(expected));
  }),
);
