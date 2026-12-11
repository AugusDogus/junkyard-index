import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { inventoryVin } from "../inventory-vin.ts";
import { hollanderVin } from "./vin.ts";
import { hollanderPhoto } from "./photo.ts";
import type { HollanderRow } from "./roster.ts";
import type { HollanderYard } from "./yards.ts";

export const hollanderIdentity = (raw: string) => inventoryVin(raw, "");

function hollanderYear(value: string, currentYear: number): number | null {
  if (!/^'\d{2}$/.test(value)) return null;
  const suffix = Number(value.slice(1));

  // All possible centuries under the canonical vehicle-year contract.
  const candidates = [1800 + suffix, 1900 + suffix, 2000 + suffix].filter(
    (year) => year >= 1886 && year <= currentYear + 1,
  );

  // These native rosters use modern Hollander codes. Use the latest valid century.
  return candidates.at(-1) ?? null;
}

const hollanderMake = (value: string) =>
  normalizeCanonicalMake(value.replace(/^ALFA-ROMEO$/i, "Alfa Romeo"));

const required = (value: string | null | undefined) =>
  !!value?.trim() && !/^(?:unknown|none|other|null|n\/?a|0+)$/i.test(value.trim());

function decodedMake(value: string | null | undefined, vin: string) {
  if (!required(value)) return null;

  if (value?.trim().toUpperCase() === "SPRINTER (DODGE OR FREIGHTLINER)") {
    // NHTSA DecodeWMI lists Freightliner as WD2's concrete make, alongside
    // this ambiguous model family. Prefer that real make when no native make
    // is available. Other WMIs need independent qualification.
    return vin.startsWith("WD2") ? "FREIGHTLINER" : null;
  }

  return value ?? null;
}

export function assessHollanderRow(
  yard: HollanderYard,
  row: HollanderRow,
  decoded: string | null,
  currentYear: number,
  conflicted: boolean,
) {
  const identity = hollanderIdentity(row.vin);
  const vin = hollanderVin(row.vin);
  const year = hollanderYear(row.displayYear, currentYear);
  const native = required(row.make) ? row.make : null;
  const lookup = vin ? decodedMake(decoded, vin) : null;
  const make = native ?? (required(lookup) ? lookup : null);

  const warning =
    native && lookup && hollanderMake(native) !== hollanderMake(lookup)
      ? `${yard.name} VIN ${row.vin}: published make ${native} conflicts with NHTSA ${lookup}; published make retained.`
      : null;

  if (!vin || year === null || !make || !required(row.model) || conflicted)
    return { kind: "rejected" as const, identity, warning };
  const region = Region.fromAbbr(yard.state);

  if (!region) throw new Error("Unrecognized state in Hollander yard registry: " + yard.state);

  return {
    kind: "accepted" as const,
    warning,
    vehicle: {
      source: "hollanderstores" as const,
      vin,
      year,
      make: hollanderMake(make),
      model: row.model,
      stockNumber: required(row.stock) ? row.stock : null,
      color: null,
      imageUrl: hollanderPhoto(row.imageUrl),
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: region.name,
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.url,
      partsUrl: row.url,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    },
  };
}
