import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import type { Donor } from "./donor.ts";
import { ALSHNED_YARD } from "./yard.ts";

const optional = (v: string | null | undefined): string | null => {
  const s = v?.trim() ?? "";

  return /[a-z0-9]/i.test(s) && !/^(?:other|unknown|none|null|n\/?a|0+)$/i.test(s) ? s : null;
};

export function assessDonor(donor: Donor) {
  // The explicit native vendor must also occur in the independently published
  // donor title. Retain the entire source model description, including trim.
  const title = /^Donor vehicle (\d{4}) (.+)$/.exec(donor.title);

  const year = title?.[1] ?? "",
    rest = title?.[2] ?? "";

  const brand = optional(donor.brand),
    make = normalizeCanonicalMake(brand ?? "");

  const model =
    brand && rest.toLowerCase().startsWith(brand.toLowerCase() + " ")
      ? rest.slice(brand.length + 1).trim()
      : "";

  const vin = inventoryVin(donor.vin, year);

  const observedVins = [
    ...new Set(
      [donor.vin, donor.jsonVin, ...donor.vinClaims].flatMap((v) => {
        const parsed = inventoryVin(v, year);

        return parsed ? [parsed] : [];
      }),
    ),
  ];

  const reasons: string[] = [];

  if (
    !title ||
    Number(year) < 1886 ||
    Number(year) > 2100 ||
    !brand ||
    !/[a-z]/i.test(brand) ||
    !optional(model)
  )
    reasons.push("conflicting-native-make");

  if (!vin) reasons.push("missing-or-invalid-native-identity");

  if (donor.vin !== donor.jsonVin || observedVins.length > 1)
    reasons.push("conflicting-native-vin");

  if (donor.title !== donor.card.title || donor.heading !== donor.card.title)
    reasons.push("conflicting-native-heading");

  if (donor.brand.toLowerCase() !== donor.card.vendor.toLowerCase())
    reasons.push("conflicting-native-vendor");

  const common = {
    donor,
    observedVins,
    signature: JSON.stringify([
      donor.title,
      donor.heading,
      donor.brand.toLowerCase(),
      donor.card.vendor.toLowerCase(),
      donor.active,
    ]),
  };

  if (!donor.active) return { ...common, status: "excluded" as const };

  if (reasons.length || !vin) return { ...common, status: "rejected" as const, reasons };

  const vehicle = {
    source: ALSHNED_YARD.source,
    vin,
    year: Number(year),
    make,
    model,
    stockNumber: optional(donor.stock),
    color: normalizeCanonicalColor(optional(donor.fields["Exterior Color"])),
    imageUrl: donor.imageUrl,
    availableDate: null,
    locationCode: ALSHNED_YARD.code,
    locationName: ALSHNED_YARD.name,
    locationCity: ALSHNED_YARD.city,
    state: "Pennsylvania",
    stateAbbr: "PA",
    lat: ALSHNED_YARD.lat,
    lng: ALSHNED_YARD.lng,
    detailsUrl: donor.card.url,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: null,
    space: null,
    engine: optional(donor.fields.Engine),
    transmission: optional(donor.fields.Transmission),
    trim: null,
  };

  return { ...common, status: "accepted" as const, vehicle };
}
