import type { VehicleDestination } from "./vehicle-destination.ts";

const A1_INVENTORY = "https://a1-metals.com/inventory-v2/a1-metals";
const JDM_YARD = "https://ario.autorecycler.io/yard/jdm-automotive-recycling";

/** How to treat a stored AutoRecycler catalog link, else null. */
export function autorecyclerYardSearch(url: URL): VehicleDestination | null {
  if (url.origin === "https://app.autorecycler.io" && url.pathname.startsWith("/details/")) {
    return {
      kind: "unavailable",
      explanation:
        "AutoRecycler removed this vehicle's page. Use the VIN and yard to identify this vehicle.",
    };
  }

  const params = [...url.searchParams.keys()];

  if (
    `${url.origin}${url.pathname}` === A1_INVENTORY &&
    !url.hash &&
    params.length === 2 &&
    url.searchParams.get("make") &&
    url.searchParams.get("model")
  ) {
    return {
      kind: "manual-search",
      href: url.href,
      label: "Search provider inventory",
      explanation:
        "The yard's site lists this make and model, and sometimes every vehicle of this make. Find the year, then open More Info and match the stock number.",
    };
  }

  if (url.href === JDM_YARD) {
    return {
      kind: "manual-search",
      href: url.href,
      label: "Search provider inventory",
      explanation:
        "Set the year, make and model and search, then open the vehicle and match its VIN.",
    };
  }

  return null;
}
