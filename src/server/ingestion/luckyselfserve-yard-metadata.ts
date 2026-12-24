import type { Yard } from "~/lib/yard";

export const LUCKYSELFSERVE_ORIGIN = "https://luckyselfserve.com";
export const LUCKYSELFSERVE_CATALOG = `${LUCKYSELFSERVE_ORIGIN}/inventory/`;
export const LUCKYSELFSERVE_AJAX_URL = `${LUCKYSELFSERVE_ORIGIN}/wp-admin/admin-ajax.php`;
export const LUCKYSELFSERVE_PAGE_SIZE = 30;
// Floor = floor(1,846 verified live census accepted / 3); updated from 2026-12-23 live soak.
export const LUCKYSELFSERVE_MINIMUM = 615;

export type LuckyselfserveYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "luckyselfserve";
  lat: number;
  lng: number;
};

// Official Grand Rapids yard metadata from https://luckyselfserve.com/contact-us/
// and the Google Maps pin on https://luckyselfserve.com/ (42.9982056, -85.6886634),
// corroborated within 173 m by US Census Public_AR_Current exact address match for
// 1981 Alpine Ave NW, Grand Rapids, MI 49504 (42.999753516498, -85.688535372925)
// on 2026-12-23 UTC.
export const LUCKYSELFSERVE_YARD = {
  source: "luckyselfserve",
  code: "grand-rapids",
  name: "Lucky's Self Serve",
  operator: "Lucky's Self Serve",
  address: "1981 Alpine Ave NW",
  city: "Grand Rapids",
  state: "MI",
  postalCode: "49504",
  phone: "616-257-1346",
  email: "info@luckyselfserve.com",
  lat: 42.9982056,
  lng: -85.6886634,
  websiteUrl: `${LUCKYSELFSERVE_ORIGIN}/`,
} as const satisfies LuckyselfserveYard;

export function luckyselfserveListingUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim(), LUCKYSELFSERVE_ORIGIN);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "luckyselfserve.com" &&
      parsed.hostname !== "www.luckyselfserve.com") ||
    !/^\/listings\/[a-z0-9-]+\/?$/i.test(parsed.pathname) ||
    parsed.search ||
    parsed.hash
  )
    return null;
  parsed.hostname = "luckyselfserve.com";
  return parsed.href;
}

export function luckyselfserveImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "ik.imagekit.io" &&
      parsed.hostname !== "luckyselfserve.com" &&
      parsed.hostname !== "www.luckyselfserve.com")
  )
    return null;
  return parsed.href;
}
