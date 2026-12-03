import { inventoryVin } from "../inventory-vin.ts";
import { cstruckChecksum } from "./cstruck-snapshot.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import type { HeavyTruckPartsRecord } from "./record.ts";
import type { HtpSupplier } from "./marketplace-yards.ts";

const key = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();
const missing = (s: string) => /^(?:|UNKNOWN|OTHER|NONE|NULL|N\/?A|-|0+)$/.test(key(s));

const salvage =
  /\b(?:salvage|parts (?:only|truck|vehicle)|for parts|dismantl\w*|wreck\w*|does not run|not running|no start|no compression|some of truck apart|missing fuel tank|needs injection pump|no transmission|can ?not be sold complete)\b/i;

const equipmentMakes = new Set([
  "ATTACHMENT",
  "DEERE",
  "JOHN DEERE",
  "HYSTER",
  "TCM",
  "GROVE",
  "SIMON",
  "YALE",
  "KOMATSU",
  "BOBCAT",
  "CASE",
  "CLARK",
  "GENIE",
  "JLG",
  "BLAW-KNOX",
  "EUCLID",
  "ROADTEC",
  "SULLAIR",
  "INGERSOL RAND",
]);

function htpExclusion(r: HeavyTruckPartsRecord, s: HtpSupplier): string | null {
  const identity = key(`${r.make} ${r.model}`);

  if (
    equipmentMakes.has(key(r.make)) ||
    (["CAT", "CATERPILLAR"].includes(key(r.make)) && !/^CT(?:660|680)$/.test(key(r.model))) ||
    /^(?:HEIL PNEUMATIC|TALBERT RGN|EPIC 6P|AVALON TAHOE|UNIVERSAL CAR CRUSHER)$/.test(identity) ||
    /\b(?:TRAILER|GOLF CART|FORKLIFT|EXCAVATOR|BACKHOE|SKID STEER|ATTACHMENT|BOAT|WAVERUNNER|WHEEL LOADER|CAR CRUSHER|COMPRESSOR)\b/.test(
      identity,
    ) ||
    /^NISSAN OPTIMUM/.test(identity)
  )
    return "equipment-trailer-or-golf-cart";

  if (/whole truck for resale/i.test(r.url + " " + r.description)) return "retail-resale";
  // American has separate dealership and parts operations. A generic USED label
  // does not establish that a whole truck is a salvage unit.

  if (s.code === "american" && !salvage.test(r.description)) return "unproven-salvage-unit";

  if (
    (r.price?.startsWith("$") ||
      /\b(?:[\d,]+\s+miles|test drvn|runs (?:and drives|great|good)|ready to (?:work|haul|go)|fleet maintained|super nice)\b/i.test(
        r.description,
      )) &&
    !salvage.test(r.description)
  )
    return "retail-resale";

  return null;
}
// Exact native HTP labels, not make/model inference from descriptions or VINs.

const makeAliases = new Map([
  ["WESTERN STAR TR", "Western Star"],
  ["WHITEGMC", "White GMC"],
  ["UD TRUCK", "UD"],
]);

function marketplaceVehicle(s: HtpSupplier, r: HeavyTruckPartsRecord, vin: string, year: number) {
  const region = Region.fromAbbr(s.yard.state);

  if (!region) throw new Error(`HTP ${s.code} has no verified physical yard coordinates`);

  return {
    source: s.yard.source,
    vin,
    year,
    make: makeAliases.get(key(r.make)) ?? normalizeCanonicalMake(r.make),
    model: r.model,
    stockNumber: null,
    color: null,
    imageUrl: r.imageUrl,
    availableDate: null,
    locationCode: s.code,
    locationName: s.yard.name,
    locationCity: s.yard.city,
    state: region.name,
    stateAbbr: region.abbr,
    lat: s.yard.lat,
    lng: s.yard.lng,
    detailsUrl: r.url,
    partsUrl: null,
    pricesUrl: null,
    engine: r.engine ?? null,
    trim: null,
    transmission: r.transmission ?? null,
    section: null,
    row: null,
    space: null,
  };
}

export function htpSupplierSnapshot(
  s: HtpSupplier,
  records: readonly HeavyTruckPartsRecord[],
  recordedYear: number,
) {
  const vehicles = new Map<string, ReturnType<typeof marketplaceVehicle>>(),
    observedVins = new Set<string>();

  const rejected: { id: string; reason: string }[] = [],
    excluded: { id: string; reason: string }[] = [];

  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const r of records) {
    const exclusion = htpExclusion(r, s);

    if (exclusion) {
      accounting.recordsExcluded++;
      excluded.push({ id: r.id, reason: exclusion });
      continue;
    }

    const vin = inventoryVin(r.vin, r.year),
      year = Number(r.year);

    if (
      !vin ||
      missing(r.vin) ||
      !/^\d{4}$/.test(r.year) ||
      year < 1886 ||
      year > recordedYear + 1 ||
      missing(r.make) ||
      missing(r.model) ||
      (year >= 1981 && !cstruckChecksum(vin))
    ) {
      accounting.recordsRejected++;

      if (vin) observedVins.add(vin);
      rejected.push({ id: r.id, reason: "required-vehicle-identity" });
      continue;
    }

    const vehicle = marketplaceVehicle(s, r, vin, year);
    const prior = vehicles.get(vin);

    if (prior) {
      if (
        prior.year !== year ||
        key(prior.make) !== key(vehicle.make) ||
        key(prior.model) !== key(vehicle.model)
      )
        throw new Error(`HTP ${s.code} separate items conflict on one VIN`);
      accounting.duplicateVehicles++;
    } else vehicles.set(vin, vehicle);
  }

  if ([...observedVins].some((v) => vehicles.has(v)))
    throw new Error(`HTP ${s.code} rejected identity overlaps an eligible item`);
  const denominator = records.length - accounting.recordsExcluded;

  if (
    vehicles.size < s.minimum ||
    accounting.recordsRejected / denominator > 0.1 ||
    accounting.duplicateVehicles / denominator > 0.25
  )
    throw new Error(
      `HTP ${s.code} supplier quality failed: ${vehicles.size} accepted, ${accounting.recordsRejected} rejected, ${accounting.recordsExcluded} excluded, ${accounting.duplicateVehicles} duplicates`,
    );

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    rejected,
    excluded,
    accounting,
  };
}
