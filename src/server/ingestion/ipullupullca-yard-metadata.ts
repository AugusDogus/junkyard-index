import type { Yard } from "~/lib/yard";

export const IPULLUPULLCA_ORIGIN = "https://ipullupullcanada.ca";
export const IPULLUPULLCA_CATALOG = `${IPULLUPULLCA_ORIGIN}/inventory-pricing/`;
export const IPULLUPULLCA_INVENTORY_ENDPOINT = `${IPULLUPULLCA_ORIGIN}/wp-content/themes/ipull/blocks/inventory.php`;
export const IPULLUPULLCA_LOCATION_ID = "1213";
// Exact 1/3 floor from live 39-make capture (1,111 accepted / 1,177 rows).
export const IPULLUPULLCA_MINIMUM = 370;

export type IPullUPullCaYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "ipullupullca";
  lat: number;
  lng: number;
};

// Official Edmonton yard metadata published on ipullupullcanada.ca (/edmonton/ and /inventory-pricing/).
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
  websiteUrl: `${IPULLUPULLCA_ORIGIN}/edmonton/`,
} as const satisfies IPullUPullCaYard;

export function ipullupullcaMakeBody(make: string): string {
  if (
    !make ||
    make.length > 100 ||
    [...make].some((char) => char.charCodeAt(0) < 32)
  )
    throw new Error("iPull-uPull Canada make is outside directory bounds");
  return new URLSearchParams({
    make,
    model: "Any",
    location: IPULLUPULLCA_LOCATION_ID,
    type: "#inventory",
  }).toString();
}
