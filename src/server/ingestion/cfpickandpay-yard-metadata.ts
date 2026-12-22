import type { Yard } from "~/lib/yard";

export const CFPICKANDPAY_ORIGIN = "https://centralfloridapickandpay.com";
export const CFPICKANDPAY_CATALOG = `${CFPICKANDPAY_ORIGIN}/vehicle-inventory/`;
// Exact 1/3 floor from live 1,284-row HTML table census (1,284 accepted / 0 rejected).
export const CFPICKANDPAY_MINIMUM = 428;

export type CfpickandpayYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "cfpickandpay";
  lat: number;
  lng: number;
};

// Official Orlando, FL yard metadata from centralfloridapickandpay.com
// and its embedded Google Maps place pin (10694 Cosmonaut Blvd, Orlando, FL 32824).
export const CFPICKANDPAY_YARD = {
  source: "cfpickandpay",
  code: "orlando",
  name: "Central Florida Pick & Pay",
  operator: "Central Florida Pick & Pay",
  address: "10694 Cosmonaut Blvd",
  city: "Orlando",
  state: "FL",
  postalCode: "32824",
  phone: "(407) 624-3900",
  email: "hello@centralfloridapickandpay.com",
  lat: 28.4140508,
  lng: -81.3797208,
  websiteUrl: `${CFPICKANDPAY_ORIGIN}/`,
} as const satisfies CfpickandpayYard;
