import type { Yard } from "~/lib/yard";

export const WELLER_ORIGIN = "https://www.wellerselfserve.com";
export const WELLER_CATALOG = `${WELLER_ORIGIN}/inventory/`;
export const WELLER_AJAX_URL = `${WELLER_ORIGIN}/wp-admin/admin-ajax.php`;
export const WELLER_PAGE_SIZE = 10;
// Exact 1/3 floor from live 1,361-donor census (1,362 sitemap/catalog listings, 1,361 valid check-digit VINs).
export const WELLER_MINIMUM = 453;

export type WellerYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "weller";
  lat: number;
  lng: number;
};

// Official Wyoming (Grand Rapids) yard metadata from wellerselfserve.com/contact/
// and the Google Maps embed on wellerselfserve.com/inventory/.
export const WELLER_YARD = {
  source: "weller",
  code: "wyoming",
  name: "Weller Self Serve",
  operator: "Weller Self Serve",
  address: "2525 Chicago Dr SW",
  city: "Wyoming",
  state: "MI",
  postalCode: "49519",
  phone: "616-257-1360",
  email: null,
  lat: 42.9289316,
  lng: -85.7319365,
  websiteUrl: `${WELLER_ORIGIN}/`,
} as const satisfies WellerYard;

export function wellerListingUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim(), WELLER_ORIGIN);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== "www.wellerselfserve.com" ||
    !/^\/listings\/[a-z0-9-]+\/?$/i.test(parsed.pathname) ||
    parsed.search ||
    parsed.hash
  )
    return null;
  return parsed.href;
}

export function wellerImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    (parsed.hostname !== "ik.imagekit.io" &&
      parsed.hostname !== "www.wellerselfserve.com")
  )
    return null;
  return parsed.href;
}
