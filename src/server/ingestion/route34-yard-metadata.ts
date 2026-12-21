import type { Yard } from "~/lib/yard";

export const ROUTE34_ORIGIN = "https://route34upullm.com";
export const ROUTE34_CATALOG = `${ROUTE34_ORIGIN}/inventory/`;
// Exact 1/3 floor from live 355-row HTML table census (330 accepted / 25 malformed VINs).
export const ROUTE34_MINIMUM = 110;

export type Route34Yard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "route34";
  lat: number;
  lng: number;
};

// Official Auburn, NY yard metadata from route34upullm.com/contact/
// and US Census Geocoder match for 6983 N Street Rd, Auburn, NY 13021.
export const ROUTE34_YARD = {
  source: "route34",
  code: "auburn",
  name: "Route 34 U-PULL-M",
  operator: "Route 34 U-PULL-M",
  address: "6983 North Street Road",
  city: "Auburn",
  state: "NY",
  postalCode: "13021",
  phone: "(315) 252-3006",
  email: "route34upullm@gmail.com",
  lat: 42.956061,
  lng: -76.564574,
  websiteUrl: `${ROUTE34_ORIGIN}/`,
} as const satisfies Route34Yard;
