import type { Yard } from "~/lib/yard";
export const BUDGET_CATALOG = "https://budgetupullit.com/current-inventory/";
export const BUDGET_ORIGIN = new URL(BUDGET_CATALOG).origin;
export const BUDGET_MINIMUM = 535;
export type BudgetYard = Omit<Yard, "source" | "lat" | "lng"> & {
  source: "budget";
  lat: number;
  lng: number;
};
// Official inventory page address, phone and published map marker.
export const BUDGET_YARD = {
  source: "budget",
  code: "winter-garden",
  name: "Budget U Pull It",
  operator: "Budget U Pull It",
  address: "881 South 9th Street",
  city: "Winter Garden",
  state: "FL",
  postalCode: "34787",
  phone: "407-656-4707",
  email: null,
  lat: 28.553931,
  lng: -81.574973,
  websiteUrl: "https://budgetupullit.com/",
} as const satisfies BudgetYard;
function validMake(make: string) {
  return (
    make.length <= 100 && [...make].every((char) => char.charCodeAt(0) >= 32)
  );
}
export function budgetPageUrl(make: string): string {
  if (!validMake(make))
    throw new Error("Budget make is outside the native directory bounds");
  return BUDGET_CATALOG + "?make=" + encodeURIComponent(make) + "&model=";
}

export function budgetRequestUrl(page: string, timestamp: number): string {
  const url = new URL(page);
  url.searchParams.set("ji_census", String(timestamp));
  return url.href;
}

export function isBudgetRequestUrl(url: URL): boolean {
  const make = url.searchParams.get("make");
  const timestamp = Number(url.searchParams.get("ji_census"));
  return (
    make !== null &&
    validMake(make) &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= 0 &&
    url.href === budgetRequestUrl(budgetPageUrl(make), timestamp)
  );
}
