import type { VehicleDestination } from "./vehicle-destination";

/**
 * Where buyers find a vehicle from AutoRecycler's own catalog. Ingestion
 * stored `app.autorecycler.io/details/<id>` links until December 2026, when
 * those pages started returning 404, and no AutoRecycler or Ario page opens
 * one of these vehicles by its catalog id. Two yards have a search page
 * instead; other yards' vehicles get no link.
 */
const A1_METALS =
  "1348695171700984260__LOOKUP__1672882562847x152496749538181120";
const JDM = "1348695171700984260__LOOKUP__1727808874603x499378618447920300";

// A-1's own site runs AutoRecycler's inventory page, which filters by an
// exact make and model name. It sometimes shows all of the make's vehicles,
// even for a listed model (Dodge Dakota, December 2026).
const A1_INVENTORY = "https://a1-metals.com/inventory-v2/a1-metals";
// JDM's Ario yard page searches its inventory. Its vehicles have Ario ids,
// but this catalog does not carry them.
const JDM_YARD = "https://ario.autorecycler.io/yard/jdm-automotive-recycling";

/** The search page for a vehicle at an AutoRecycler yard, else null. */
function href(yard: string, make: string, model: string): string | null {
  if (yard === A1_METALS)
    return `${A1_INVENTORY}?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}`;
  return yard === JDM ? JDM_YARD : null;
}

/** How to treat a stored AutoRecycler catalog link, else null. */
function destination(stored: string): VehicleDestination | null {
  const url = URL.canParse(stored) ? new URL(stored) : null;
  if (!url) return null;
  if (
    url.origin === "https://app.autorecycler.io" &&
    url.pathname.startsWith("/details/")
  ) {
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

export const AutorecyclerYardSearch = { href, destination } as const;
