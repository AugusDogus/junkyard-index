import type { Yard } from "~/lib/yard";

export const OEMGARAGE_ORIGIN = "https://oe-mgarage.com";
export const OEMGARAGE_CATALOG =
  OEMGARAGE_ORIGIN + "/collections/vehicles-dismantled";
export const OEMGARAGE_MAX_BYTES = 4 * 1024 * 1024;
export type OemgarageYard = Omit<Yard, "source"> & { source: "oemgarage" };
// The native footer published 5808 Dawson Street (the Unit A sales office,
// FLHSMV independent dealer license VI 1055918-1) until 2026-12-01, then
// 5818/20 Dawson Street (the dismantling premises, FLHSMV salvage dealer
// license SD 1132731-1 at 5818-20-22-24 Dawson St). Both licenses belong to
// Dov Auto Sales Inc. on the same block, so either one proves the same owner.
export const OEMGARAGE_LICENSED_PREMISES = [
  "5818/20 Dawson Street, Hollywood FL 33023",
  "5808 Dawson Street, Hollywood FL 33023",
] as const;
// 5818 Dawson St matched by Census on 2026-12-01. These are interpolated
// street-range coordinates (5800 through 5898), not a rooftop.
export const OEMGARAGE_YARD = {
  source: "oemgarage",
  code: "hollywood",
  name: "oeM Garage",
  operator: "oeM Garage / DOV Auto Sales",
  address: "5818/20 Dawson Street",
  city: "Hollywood",
  state: "FL",
  postalCode: "33023",
  phone: "954-882-3346",
  email: "Sales@oe-mgarage.com",
  websiteUrl: OEMGARAGE_ORIGIN,
  lat: 26.001033748906,
  lng: -80.203596588844,
} as const satisfies OemgarageYard;
