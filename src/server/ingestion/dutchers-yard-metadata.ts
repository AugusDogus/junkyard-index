import type { Yard } from "~/lib/yard";
import { htpStoreUrl } from "./heavytruckparts-yard-metadata";

export const DUTCHERS_ORIGIN = "https://www.heavytruckparts.net";
/** Dutcher's heavy division store on heavytruckparts.net. */
export const DUTCHERS_STORE_REF = { supplier: "3987345", store: "1" } as const;
export const DUTCHERS_STORE = htpStoreUrl(DUTCHERS_STORE_REF);
export const DUTCHERS_SCOPE =
  "https://dutchersinc.com/fresh-heavy-duty-parts-vehicles/";
export const DUTCHERS_CATEGORY = "/search/Any/Any/Complete-Vehicle";
export const DUTCHERS_PAGE_SIZE = 25;
export const DUTCHERS_MAX_PAGES = 80;
export const DUTCHERS_MAX_BYTES = 2 * 1024 * 1024;

// Census Public_AR_Current exact-address match, 2026-11-15. Street-range
// interpolation on TIGER 46498168, right side, 4599-4401. Not a rooftop point.
// Saved receipt: research/ga_fl_al/refill04/dutchers-census-geocode.meta.json.
export const DUTCHERS_YARD = {
  source: "dutchers",
  code: "morrisville-heavy",
  name: "Dutcher's Inc Heavy Truck Division",
  operator: "Dutcher's Inc.",
  address: "4495 Cramer Road",
  city: "Morrisville",
  state: "NY",
  postalCode: "13408",
  phone: "315-684-9212",
  email: null,
  lat: 42.925718104003,
  lng: -75.631415836247,
  websiteUrl: DUTCHERS_SCOPE,
} as const satisfies Omit<Yard, "source"> & { source: "dutchers" };
