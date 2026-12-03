import { inventoryVin } from "../inventory-vin.ts";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { vinplusOptionalText, type VinplusRecord } from "../vinplus/protocol.ts";
import { vinplusPublicDate } from "../vinplus/date.ts";
import { Schema } from "effect";
import type { PickersNativeRow } from "./pickers-parser.ts";
import { PICKERS_DEFAULT_SITE, type PickersSite } from "./pickers-yards.ts";

function pickersNativeDate(row: PickersNativeRow): string | null {
  const raw = row.date;
  const match = raw && /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);

  return match
    ? (vinplusPublicDate(
        match[3] + "-" + match[1]?.padStart(2, "0") + "-" + match[2]?.padStart(2, "0"),
      )?.day ?? null)
    : null;
}

export function transformPickersRecord(
  native: PickersNativeRow | null,
  api: (VinplusRecord & { readonly conflicts: readonly string[] }) | null,
  site: PickersSite = PICKERS_DEFAULT_SITE,
) {
  if (api && api.yardLocation !== site.vendorName)
    throw new Error("Pickers API record belongs to a different physical yard: " + api.stock);
  const rawVin = api?.vin;
  const year = native?.year ?? api?.year;

  const vin = Schema.is(Schema.String)(rawVin)
    ? inventoryVin(rawVin, year === null || year === undefined ? "" : String(year))
    : null;

  if (!native) return { status: "quarantined" as const, vin, reason: "active-scope-unproven" };

  if (!api) return { status: "incomplete" as const, vin: null, reason: "missing-enrichment" };

  if (api.conflicts.length)
    return {
      status: "incomplete" as const,
      vin: null,
      reason: "invalid-required-fields",
    };

  if (native.year !== null && native.year !== api.year)
    throw new Error("Pickers native/API year conflicts for stock " + native.stock);
  const make = normalizeCanonicalMake(native.make);
  const model = vinplusOptionalText(native.model);

  if (
    !vin ||
    native.year === null ||
    !vinplusOptionalText(native.make) ||
    !model ||
    /^(?:other|unknown)$/i.test(make)
  )
    return { status: "incomplete" as const, vin, reason: "invalid-required-fields" };
  const image = native.image;
  const url = image !== null ? URL.parse(image) : null;

  return {
    status: "available" as const,
    vehicle: {
      vin,
      source: site.yard.source,
      year: native.year,
      make,
      model,
      color: normalizeCanonicalColor(vinplusOptionalText(native.color)),
      stockNumber: native.stock,
      imageUrl:
        url?.origin === site.origin &&
        url.pathname === "/" + site.photoDirectory + "/" + native.stock + ".jpg" &&
        !url.username &&
        !url.password
          ? url.href
          : null,
      availableDate: pickersNativeDate(native),
      locationCode: site.yard.code,
      locationName: site.yard.name,
      locationCity: site.yard.city,
      state: site.stateName,
      stateAbbr: site.yard.state,
      lat: site.yard.lat,
      lng: site.yard.lng,
      section: null,
      row: vinplusOptionalText(native.row),
      space: null,
      detailsUrl: site.origin + "/Home/Inventory",
      partsUrl: null,
      pricesUrl: site.origin + "/Home/PartPrices",
      engine: vinplusOptionalText(native.reference),
      trim: null,
      transmission: null,
    },
  };
}
