import type { Yard } from "~/lib/yard";

export const ACEPICKAPART_ORIGIN = "https://acepickapart.com";
export const ACEPICKAPART_INVENTORY_URL = `${ACEPICKAPART_ORIGIN}/search-inventory/`;
export const ACEPICKAPART_AJAX_URL = `${ACEPICKAPART_ORIGIN}/wp-content/themes/jupiter/ajax.php`;

export function acepickapartMakeUrl(make: string): string {
  const trimmed = make.trim();
  if (!trimmed) {
    throw new Error("Ace Pick-A-Part make query cannot be empty");
  }
  return `${ACEPICKAPART_AJAX_URL}?inner_search=true&make=${encodeURIComponent(trimmed)}`;
}

export function acepickapartImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, ACEPICKAPART_INVENTORY_URL);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "acepickapart.com" &&
      parsed.hostname !== "www.acepickapart.com")
  ) {
    return null;
  }
  if (
    !/^\/ProductFolders\/[^/]+\/[^/]+\.(?:jpe?g|png|webp)$/i.test(
      parsed.pathname,
    )
  ) {
    return null;
  }
  parsed.hostname = "acepickapart.com";
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString();
}

export type AcepickapartYard = Omit<Yard, "source"> & {
  source: "acepickapart";
};

// Address and phone verified on https://acepickapart.com/ ("9152 N. Main Street,
// Jacksonville FL, 32218", "904-765-5507") and coordinates verified via US Census
// Geocoder Public_AR_Current exact match (30.406598, -81.650088) on 2026-12-28 UTC.
export const ACEPICKAPART_YARD = {
  source: "acepickapart",
  code: "jacksonville",
  name: "Ace Pick-A-Part",
  operator: "Ace Pick-A-Part",
  address: "9152 N. Main Street",
  city: "Jacksonville",
  state: "FL",
  postalCode: "32218",
  phone: "904-765-5507",
  email: null,
  lat: 30.406598,
  lng: -81.650088,
  websiteUrl: `${ACEPICKAPART_ORIGIN}/`,
} as const satisfies AcepickapartYard;

// Floor = floor(verified live in-yard census accepted / 3); from 2026-12-28 live audit (2,174 accepted).
export const ACEPICKAPART_MINIMUM = 724;
