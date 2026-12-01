/**
 * Links to one Ario (AutoRecycler) vehicle. The yard's own page, the one
 * yards embed on their websites, reads `inventory`, opens that vehicle's
 * panel, and falls back to the yard's inventory when the vehicle is gone.
 *
 * Ingestion stored `/search?yard=&inv=` links until December 2026. Ario now
 * redirects those to its marketplace, which ignores both parameters and shows
 * its homepage, so `fromLegacy` maps stored links to the working shape.
 */
const ORIGIN = "https://ario.autorecycler.io";

function href(yard: string, inventoryId: string): string {
  return `${ORIGIN}/yard/${encodeURIComponent(yard)}?inventory=${encodeURIComponent(inventoryId)}`;
}

/** The working link for a stored `/search?yard=&inv=` link, else null. */
function fromLegacy(stored: string): string | null {
  const url = URL.canParse(stored) ? new URL(stored) : null;
  const yard = url?.searchParams.get("yard");
  const inventoryId = url?.searchParams.get("inv");
  return url?.origin === ORIGIN &&
    url.pathname === "/search" &&
    yard &&
    inventoryId
    ? href(yard, inventoryId)
    : null;
}

function isVehicle(link: string): boolean {
  const url = URL.canParse(link) ? new URL(link) : null;
  return (
    url?.origin === ORIGIN &&
    url.pathname.startsWith("/yard/") &&
    Boolean(url.searchParams.get("inventory"))
  );
}

export const ArioVehicleLink = { href, fromLegacy, isVehicle } as const;
