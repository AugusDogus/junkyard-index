import type { Yard } from "~/lib/yard";
import { htpListingUrl, htpStoreUrl } from "./heavytruckparts-yard-metadata";

export const CSTRUCK_ORIGIN = "https://www.heavytruckparts.net";
/** C&S's store on heavytruckparts.net. */
export const CSTRUCK_STORE_REF = { supplier: "7131988", store: "1" } as const;
export const CSTRUCK_CATALOG = htpListingUrl(CSTRUCK_STORE_REF, 1);
export const CSTRUCK_STORE = htpStoreUrl(CSTRUCK_STORE_REF);
export const CSTRUCK_MAX_REQUESTS = 40;
export const CSTRUCK_MAX_BYTES = 2 * 1024 * 1024;
export const CSTRUCK_MAX_CURSOR_BYTES = 4 * 1024 * 1024;
export const CSTRUCK_YARD = {
  source: "cstruck",
  code: "pukwana",
  name: "C&S Truck Sales & Salvage",
  operator: "C & S Truck Sales, LLC",
  address: "24988 350th Ave",
  city: "Pukwana",
  state: "SD",
  postalCode: "57370",
  phone: "605-894-4100",
  email: null,
  // Census Public_AR_Current exact match, 2026-11-15. TIGER 199152457,
  // right side, range 24998-24900. Address interpolation, not a city centroid.
  lat: 43.760066942433,
  lng: -99.182783487055,
  websiteUrl: "https://candstrucksales.com/",
} as const satisfies Yard;
