import type { Yard } from "~/lib/yard";

export const IPULLUPULLCA_ORIGIN = "https://ipullupullcanada.ca";
export const IPULLUPULLCA_EXPORT_URL = IPULLUPULLCA_ORIGIN + "/edmonton.csv";
export const IPULLUPULLCA_INVENTORY_URL =
  IPULLUPULLCA_ORIGIN + "/inventory-pricing/";
export const IPULLUPULLCA_LOCATION_URL = IPULLUPULLCA_ORIGIN + "/edmonton/";
export const IPULLUPULLCA_MAX_CATALOG_RECORDS = 20_000;
// Complete native CSV export: 1,154 usable unique donors of 1,177 rows on 2026-12-18.
export const IPULLUPULLCA_MINIMUM = 384;

export type IPullUPullCaYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "ipullupullca";
  lat: number;
  lng: number;
};

// Official Edmonton location page (/edmonton/) address, phone and Google Maps pin.
export const IPULLUPULLCA_YARD = {
  source: "ipullupullca",
  code: "edmonton",
  name: "iPull-uPull - Edmonton",
  operator: "iPull-uPull",
  address: "1201 76 Ave NW",
  city: "Edmonton",
  state: "AB",
  postalCode: "T6P 1P2",
  phone: "(780) 930-5622",
  email: null,
  lat: 53.5114315,
  lng: -113.3661287,
  websiteUrl: IPULLUPULLCA_LOCATION_URL,
} as const satisfies IPullUPullCaYard;
