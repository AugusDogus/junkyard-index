import type { Yard } from "~/lib/yard";

export const JACKSUSED_ORIGIN = "https://www.jacksusedautoparts.com";
export const JACKSUSED_API_URL = `${JACKSUSED_ORIGIN}/api/v1/vehicles/public-vehicles/`;
export const JACKSUSED_PAGE_SIZE = 100;
export const JACKSUSED_EXPECTED_YARD_ID = 1;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function jacksusedPageUrl(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(`Invalid Jack's Used Auto Parts page number: ${String(page)}`);
  }
  return `${JACKSUSED_API_URL}?page=${page}&page_size=${JACKSUSED_PAGE_SIZE}`;
}

export function jacksusedListingUrl(rawId: string): string | null {
  const id = rawId.trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) return null;
  return `${JACKSUSED_ORIGIN}/inventory/?vehicle=${id}`;
}

export type JacksusedYard = Omit<Yard, "source"> & { source: "jacksused" };

// Address and phone verified on https://www.jacksusedautoparts.com/contact/ ("4500 Kellogg Ave,
// Cincinnati, Ohio 45226", "(513) 321-7775") and coordinates verified via US Census Geocoder
// Public_AR_Current exact match (39.097362, -84.430196) on 2026-12-25 UTC.
export const JACKSUSED_YARD = {
  source: "jacksused",
  code: "cincinnati",
  name: "Jack's Used Auto Parts",
  operator: "Jack's Used Auto Parts",
  address: "4500 Kellogg Ave",
  city: "Cincinnati",
  state: "OH",
  postalCode: "45226",
  phone: "513-321-7775",
  email: null,
  lat: 39.097362,
  lng: -84.430196,
  websiteUrl: `${JACKSUSED_ORIGIN}/`,
} as const satisfies JacksusedYard;

// Floor = floor(verified live census accepted / 3); updated from 2026-12-25 live audit (894 accepted).
export const JACKSUSED_MINIMUM = 298;
