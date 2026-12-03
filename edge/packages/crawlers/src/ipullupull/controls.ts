const IPULLUPULL_ORIGIN = "https://ipullupull.com";
export const IPULLUPULL_DIRECTORY_URL = IPULLUPULL_ORIGIN + "/locations/";
export const IPULLUPULL_INVENTORY_URL = IPULLUPULL_ORIGIN + "/inventory-pricing/";

export const IPULLUPULL_EXPORT_URL =
  IPULLUPULL_INVENTORY_URL + "?ipull_export=1&slug=inventory-pricing&type=inventory&format=csv";

export const IPULLUPULL_MEDIA_PAGE_SIZE = 96;
export const IPULLUPULL_MAX_CATALOG_RECORDS = 20_000;

export function ipullUPullMediaUrl(page: number) {
  const url = new URL(IPULLUPULL_INVENTORY_URL);
  url.searchParams.set("ipull_inventory_pricing_perpage", String(IPULLUPULL_MEDIA_PAGE_SIZE));
  url.searchParams.set("ipull_inventory_pricing_sort", "stock_number");
  url.searchParams.set("ipull_inventory_pricing_order", "asc");
  url.searchParams.set("ipull_inventory_pricing_page", String(page));

  return url.href;
}

export const IPULLUPULL_YARD_CODES = [
  "IPULLUPULL-FRESNO-CA",
  "IPULLUPULL-POMONA-CA",
  "IPULLUPULL-SACRAMENTO-CA",
  "IPULLUPULL-STOCKTON-CA",
] as const;
