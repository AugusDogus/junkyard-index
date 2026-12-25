import { parseProviderUrl } from "./provider-url.ts";

/**
 * Links to one vehicle on a URG yard site running the WordPress
 * `aps-pro-plugin`. Since December 2026 those sites answer every vehicle page
 * (`/{parts|used-parts}/MAKE/MODEL/STOCK/YEAR`) with 410 "That part has been
 * sold", even for vehicles their inventory lists. The model's inventory page
 * still lists the vehicle in a card whose `id` is its stock number, so
 * `fromVehiclePage` maps stored links to that page, anchored at the card.
 * It shows at most 500 cards. Sites on `iis-pro-v2` are unaffected.
 */
const HOSTS: ReadonlySet<string> = new Set([
  "caltonautoparts.com",
  "centralautoliq.com",
  "aviationauto.com",
  "hondapartsused.com",
  "jimsimport.com",
]);

const VEHICLE_PATH = /^\/(parts|used-parts)\/([^/]+)\/([^/]+)\/([^/]+)\/\d{4}\/?$/;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // Malformed percent encoding: keep what the server sent.
    return segment;
  }
}

/** The model inventory page at the vehicle's card for a stored vehicle page
 * link on an affected host, else null. */
function fromVehiclePage(stored: string): string | null {
  const url = parseProviderUrl(stored);

  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    !HOSTS.has(url.hostname.replace(/^www\./, ""))
  )
    return null;
  const match = VEHICLE_PATH.exec(url.pathname);

  if (!match) return null;
  const [, prefix, make, model, stock] = match;

  if (!prefix || !make || !model || !stock) return null;
  // Vehicle links spell an ampersand "_and__"; model pages spell it "_-and_".
  // Inverse of the encoders in calton/record.ts and urgiis/tenant.ts in packages/crawlers.
  const modelPage = model.replaceAll("_and__", "_-and_");

  return `${url.origin}/${prefix}/${make}/${modelPage}/#${encodeURIComponent(decodeSegment(stock))}`;
}

export const UrgVehicleLink = { fromVehiclePage } as const;
