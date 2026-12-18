import type { Yard } from "~/lib/yard";

export const STANDARDUPIC_ORIGIN = "https://standardautowreckers.com";
export const STANDARDUPIC_CATALOG = `${STANDARDUPIC_ORIGIN}/upic-inventory/`;
export const STANDARDUPIC_YARD_URL = `${STANDARDUPIC_ORIGIN}/upic-yard-toronto/`;
// Public Google Sheets CSV published directly on standardautowreckers.com/upic-inventory/.
export const STANDARDUPIC_PUBLISHED_CSV_URL =
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vTqoH8E231jiKALG8zOJI3J0u_5R9pRiCV2jTWqtWPjcJaQ_5LhmXrcpAz4b8rd9EWbTTeuTvh8L2ac/pub?gid=0&single=true&output=csv";
// Exact 1/3 floor from live 534-row UPIC CSV census (508 accepted / 26 malformed VINs).
export const STANDARDUPIC_MINIMUM = 169;

export type StandardupicYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "standardupic";
  lat: number;
  lng: number;
};

// Official Toronto U-PIC yard metadata from standardautowreckers.com/upic-yard-toronto/
// and its published Google Maps pin (maps.app.goo.gl/j4LuLpLD4FK3zeGbA).
export const STANDARDUPIC_YARD = {
  source: "standardupic",
  code: "toronto",
  name: "Standard Auto Wreckers - Toronto",
  operator: "Standard Auto Wreckers",
  address: "1216 Sewells Rd",
  city: "Toronto",
  state: "ON",
  postalCode: "M1X 1S1",
  phone: "416-286-8686",
  email: null,
  lat: 43.8439571,
  lng: -79.2086053,
  websiteUrl: STANDARDUPIC_YARD_URL,
} as const satisfies StandardupicYard;
