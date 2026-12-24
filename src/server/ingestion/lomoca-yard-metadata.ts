import type { Yard } from "~/lib/yard";

export const LOMOCA_ORIGIN = "https://www.lomoca.com";
export const LOMOCA_TRUCKS_URL = `${LOMOCA_ORIGIN}/trucks/`;
export const LOMOCA_SEARCH_API_URL = `${LOMOCA_ORIGIN}/wp-json/hny/v1/products/search`;
export const LOMOCA_PAGE_SIZE = 72;

export function lomocaSearchPageUrl(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(`Invalid Lomoca page number: ${String(page)}`);
  }
  return `${LOMOCA_SEARCH_API_URL}?object_type=truck&results_per_page=${LOMOCA_PAGE_SIZE}&offset=${page}&orderby=date-desc`;
}

export function lomocaListingUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim(), LOMOCA_ORIGIN);
    if (parsed.protocol !== "https:" || parsed.origin !== LOMOCA_ORIGIN) {
      return null;
    }
    if (!/^\/trucks\/\d+\/?$/.test(parsed.pathname)) {
      return null;
    }
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function lomocaImageUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim(), LOMOCA_ORIGIN);
    if (parsed.protocol !== "https:" || parsed.origin !== LOMOCA_ORIGIN) {
      return null;
    }
    if (!parsed.pathname.startsWith("/wp-content/uploads/")) {
      return null;
    }
    // Skip tiny 10px LQIP placeholder thumbnails embedded in lazy-load srcset attributes.
    if (/-10x\d+\.(?:webp|jpe?g|png)$/i.test(parsed.pathname)) {
      return null;
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export type LomocaYard = Omit<Yard, "source"> & { source: "lomoca" };

// Coordinates, address, phone, and email verified on https://www.lomoca.com/contact-us/
// (Google Maps place link @43.0076404,-79.8424324 for 115 Emerson Rd, York, ON N0A 1R0) on 2026-12-24 UTC.
export const LOMOCA_YARD = {
  source: "lomoca",
  code: "york",
  name: "Lomoca Heavy Truck Parts",
  operator: "Lomoca Heavy Truck Parts",
  address: "115 Emerson Road",
  city: "York",
  state: "ON",
  postalCode: "N0A 1R0",
  phone: "905-772-5959",
  email: "truckparts@lomoca.com",
  lat: 43.00764,
  lng: -79.842432,
  websiteUrl: `${LOMOCA_ORIGIN}/`,
} as const satisfies LomocaYard;

// Floor = floor(verified live census accepted / 3); updated from 2026-12-24 live soak (492 accepted).
export const LOMOCA_MINIMUM = 164;
