import type { Yard } from "~/lib/yard";

export const PICKNPULLSA_ORIGIN = "https://picknpullsa.com";
export const PICKNPULLSA_CATALOG = `${PICKNPULLSA_ORIGIN}/inventory`;
export const PICKNPULLSA_PAGE_SIZE = 24;
// Exact 1/3 floor from live 3,736-donor census (3,778 catalog rows, 3,736 accepted, 42 rejected).
export const PICKNPULLSA_MINIMUM = 1_245;

export type PicknpullsaYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "picknpullsa";
  lat: number;
  lng: number;
};

// Official yard metadata from picknpullsa.com JSON-LD, picknpullsa.com/yard-info,
// and geocoded street address (11795 Applewhite Rd, San Antonio, TX 78224).
export const PICKNPULLSA_YARD = {
  source: "picknpullsa",
  code: "san-antonio",
  name: "Pick-N-Pull San Antonio",
  operator: "Pick-N-Pull San Antonio",
  address: "11795 Applewhite Rd",
  city: "San Antonio",
  state: "TX",
  postalCode: "78224",
  phone: "210-298-5420",
  email: "info@picknpullsa.com",
  lat: 29.298925,
  lng: -98.5473834,
  websiteUrl: `${PICKNPULLSA_ORIGIN}/`,
} as const satisfies PicknpullsaYard;

export function picknpullsaPageUrl(page: number): string {
  return `${PICKNPULLSA_CATALOG}?page=${page}`;
}
