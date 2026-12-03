import { inventoryVin } from "../inventory-vin.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import type { HeavyTruckPartsRecord } from "./record.ts";
import { CSTRUCK_YARD } from "./cstruck-yard.ts";

const key = (raw: string) => raw.trim().replace(/\s+/g, " ").toUpperCase();
const missing = (raw: string) => /^(?:|UNKNOWN|OTHER|NONE|NULL|N\/?A|-|0+)$/.test(key(raw));
/** Standard North American check digit, used here because the complete source
 * audit found a wrong-year record that passes the shared format-only gate. */

export function cstruckChecksum(vin: string): boolean {
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;

  for (const [index, char] of [...vin].entries()) {
    const value = /^\d$/.test(char) ? Number(char) : Number(values[letters.indexOf(char)]),
      weight = weights[index];

    if (!Number.isFinite(value) || weight === undefined) return false;
    sum += value * weight;
  }

  const remainder = sum % 11;

  return vin.length === 17 && vin[8] === (remainder === 10 ? "X" : String(remainder));
}

function cstruckVehicle(r: HeavyTruckPartsRecord, vin: string) {
  return {
    source: CSTRUCK_YARD.source,
    vin,
    year: Number(r.year),
    make: normalizeCanonicalMake(r.make),
    model: r.model,
    stockNumber: null,
    color: null,
    imageUrl: r.imageUrl,
    availableDate: null,
    locationCode: CSTRUCK_YARD.code,
    locationName: CSTRUCK_YARD.name,
    locationCity: CSTRUCK_YARD.city,
    state: "South Dakota",
    stateAbbr: "SD",
    lat: CSTRUCK_YARD.lat,
    lng: CSTRUCK_YARD.lng,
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

export function cstruckSnapshot(records: readonly HeavyTruckPartsRecord[]) {
  const vehicles = new Map<string, ReturnType<typeof cstruckVehicle>>(),
    observedVins = new Set<string>();

  const rejects: { id: string; vin: string | null; reason: string }[] = [];

  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const r of records) {
    const vin = inventoryVin(r.vin, r.year);
    // This native UD listing was independently verified as a RAM VIN. Keep it
    // quarantined, never repair its make/model using decoder-derived metadata.
    const mismatch = vin === "3C63RRGL9LG210160";

    const invalid =
      !vin ||
      (Number(r.year) >= 1981 && !cstruckChecksum(vin)) ||
      !/^\d{4}$/.test(r.year) ||
      Number(r.year) < 1886 ||
      Number(r.year) > 2100 ||
      missing(r.make) ||
      missing(r.model) ||
      key(r.make) === "TRAILER" ||
      mismatch;

    if (invalid) {
      accounting.recordsRejected++;

      if (vin) observedVins.add(vin);
      rejects.push({
        id: r.id,
        vin,
        reason: mismatch ? "verified-native-VIN-mismatch" : "required-vehicle-identity",
      });
      continue;
    }

    const vehicle = cstruckVehicle(r, vin);
    const prior = vehicles.get(vin);

    if (prior) {
      if (
        prior.year !== vehicle.year ||
        key(prior.make) !== key(vehicle.make) ||
        key(prior.model) !== key(vehicle.model)
      )
        throw new Error("C&S separate items conflict on required claims for one VIN");
      accounting.duplicateVehicles++;
    } else vehicles.set(vin, vehicle);
  }

  if ([...observedVins].some((vin) => vehicles.has(vin)))
    throw new Error("C&S rejected identity also has an eligible item; inspect every native claim");

  if (
    vehicles.size < 19 ||
    accounting.duplicateVehicles / records.length > 0.25 ||
    accounting.recordsRejected / records.length > 0.1
  )
    throw new Error("C&S complete inventory failed the incumbent quality bounds");

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    rejects,
    accounting,
  };
}
