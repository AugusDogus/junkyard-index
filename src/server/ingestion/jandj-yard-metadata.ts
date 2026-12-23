import type { Yard } from "~/lib/yard";

export const JANDJ_ORIGIN = "https://jandjautowrecking.com";
export const JANDJ_CATALOG = `${JANDJ_ORIGIN}/collections/all`;
export const JANDJ_PAGE_SIZE = 250;

export function jandjProductsPageUrl(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(`Invalid J & J Auto Wrecking page number: ${String(page)}`);
  }
  return `${JANDJ_ORIGIN}/products.json?limit=${JANDJ_PAGE_SIZE}&page=${page}`;
}

export function jandjStockUrl(stockNumber: string): string {
  return `${JANDJ_CATALOG}/stock_id_${encodeURIComponent(stockNumber)}`;
}

export type JandjYard = Omit<Yard, "source"> & { source: "jandj" };

// Coordinates published in https://jandjautowrecking.com/ AutoPartsStore JSON-LD
// (40.90414, -81.68760), corroborated within 150 m by US Census Public_AR_Current
// exact address match for 8558 Black Diamond Rd, Marshallville, OH 44645
// (40.904794295512, -81.686000836554) on 2026-12-23 UTC.
export const JANDJ_YARD = {
  source: "jandj",
  code: "marshallville",
  name: "J & J Auto Wrecking",
  operator: "J & J Auto Wrecking",
  address: "8558 Black Diamond Rd",
  city: "Marshallville",
  state: "OH",
  postalCode: "44645",
  phone: "614-942-5664",
  email: "info@jnjoh.com",
  lat: 40.90414,
  lng: -81.6876,
  websiteUrl: `${JANDJ_ORIGIN}/`,
} as const satisfies JandjYard;

// Floor = floor(verified live census accepted / 3); updated from 2026-12-23 live census.
export const JANDJ_MINIMUM = 300;
