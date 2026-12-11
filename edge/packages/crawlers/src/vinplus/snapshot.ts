import { Schema } from "effect";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { inventoryVinWithCheckDigit } from "../inventory-vin-check-digit.ts";
import { vinplusPublicDate } from "./date.ts";
import { vinplusOptionalText, vinplusStableRecord, type VinplusRecord } from "./protocol.ts";
import type { VinplusTenant } from "./roster.ts";

/** US Auto Supply lists a stock's photo URL at arrival but uploads the file
 * 3 to 6 days later (probed 2026-11-26: 30/30 stocks added 6+ days earlier
 * served a photo, 0/9 added 3 or fewer days earlier did). The margin keeps
 * buyers from seeing broken photos; the next daily run picks the photo up. */
const US_AUTO_SUPPLY_PHOTO_LAG_MS = 8 * 86_400_000;

function usAutoSupplyUploadedPhoto(record: VinplusRecord, asOf: number): string | null {
  const added = vinplusPublicDate(record.dateAdded);

  if (!added) return null;
  const day = added.day;

  return asOf - Date.parse(`${day}T00:00:00Z`) >= US_AUTO_SUPPLY_PHOTO_LAG_MS
    ? record.imageUrl === `https://usautosupplymi.com/inventory-photos/${record.stock}.jpg`
      ? record.imageUrl
      : null
    : null;
}

/** `asOf` is the run time, used to tell which photos the yard has uploaded. */
export function vinplusSnapshot(
  tenant: VinplusTenant,
  records: readonly VinplusRecord[],
  asOf: number,
) {
  const vehicles: ReturnType<typeof vehicle>[] = [];
  const observedVins: string[] = [];
  const seen = new Map<string, string>();

  let rejected = 0,
    duplicates = 0;

  const { yard } = tenant;
  const stocks = new Map<string, [VinplusRecord, ...VinplusRecord[]]>();

  for (const record of records) {
    const prior = stocks.get(record.stock);

    if (prior) prior.push(record);
    else stocks.set(record.stock, [record]);
  }

  for (const versions of stocks.values()) {
    const [record] = versions;
    // Conflicting stock identities remain one rejected donor with no asserted
    // VIN, matching Pickers' stock association rule. Whole records stay in evidence.

    if (new Set(versions.map((value) => JSON.stringify(vinplusStableRecord(value)))).size !== 1) {
      rejected++;
      continue;
    }

    const vin = Schema.is(Schema.String)(record.vin)
      ? inventoryVinWithCheckDigit(record.vin, String(record.year))
      : null;

    const make = vinplusOptionalText(record.make),
      model = vinplusOptionalText(record.model);

    if (!vin || !make || !model) {
      rejected++;
      // As in BYOT, a structurally valid rejected VIN still protects prior
      // inventory presence, even when its check digit prevents publication.

      const observedVin = Schema.is(Schema.String)(record.vin)
        ? inventoryVin(record.vin, String(record.year))
        : null;

      if (observedVin) observedVins.push(observedVin);
      continue;
    }

    const identity = JSON.stringify([record.year, normalizeCanonicalMake(make), model]);
    const prior = seen.get(vin);

    if (prior !== undefined) {
      if (prior !== identity)
        throw new Error("Different stocks contradict year/make/model for VIN " + vin);
      duplicates++;
      continue;
    }

    seen.set(vin, identity);
    vehicles.push(vehicle(tenant, record, vin, make, model, asOf));
  }

  if (
    rejected / stocks.size > 0.1 ||
    duplicates / stocks.size > 0.25 ||
    vehicles.length < tenant.minimum
  )
    throw new Error(
      `${yard.name}: ${vehicles.length} accepted, ${rejected} rejected and ${duplicates} duplicate donors out of ${stocks.size}; per-yard floor, 10% rejection or 25% duplicate guard failed`,
    );

  return {
    vehicles,
    observedVins,
    accounting: {
      recordsProcessed: stocks.size,
      recordsRejected: rejected,
      recordsExcluded: 0,
      duplicateVehicles: duplicates,
    },
  };
}

function vehicle(
  tenant: VinplusTenant,
  record: VinplusRecord,
  vin: string,
  make: string,
  model: string,
  asOf: number,
) {
  const { yard } = tenant;
  const state = Region.fromAbbr(yard.state);

  if (!state) throw new Error("Configured VinPlus yard needs a valid state.");

  return {
    source: yard.source,
    vin,
    year: record.year,
    make: normalizeCanonicalMake(make),
    model,
    color: normalizeCanonicalColor(vinplusOptionalText(record.color)),
    stockNumber: record.stock,
    imageUrl: tenant.photos === "us-auto-supply" ? usAutoSupplyUploadedPhoto(record, asOf) : null,
    availableDate: vinplusPublicDate(record.dateAdded)?.value ?? null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: state.name,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: vinplusOptionalText(record.vehicleRow),
    space: null,
    detailsUrl: yard.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: vinplusOptionalText(record.engine),
    trim: null,
    transmission: vinplusOptionalText(record.transmission),
  };
}
