import type { DataSource } from "./types";

/**
 * Links to one donor vehicle on a URG parts site with its own connector.
 *
 * Ingestion stores each card's `/<prefix>/<MAKE>/<MODEL>/<STOCK>/<YEAR>`
 * donor page. Since December 8, 2026 these sites answer every donor page 410
 * ("That part has been sold"), even for donors their model pages still list.
 * The model page lists each donor as a card whose id is its stock number, so
 * `modelCard` links there, scrolled to that card. URG tenants read by
 * `urgiis` still serve donor pages and are not rewritten.
 */
const SITES: Partial<Record<DataSource, { origin: string; prefix: string }>> = {
  calton: { origin: "https://caltonautoparts.com", prefix: "parts" },
  central: { origin: "https://centralautoliq.com", prefix: "used-parts" },
  aviation: { origin: "https://aviationauto.com", prefix: "used-parts" },
  scotts: { origin: "https://hondapartsused.com", prefix: "used-parts" },
  jimsimport: { origin: "https://jimsimport.com", prefix: "used-parts" },
};

/** The model page card for a stored donor page link, else null. */
function modelCard(source: DataSource, stored: string): string | null {
  const site = SITES[source];
  const url = URL.canParse(stored) ? new URL(stored) : null;
  if (!site || url?.origin !== site.origin || url.search || url.hash)
    return null;
  const [prefix, make, model, stock, year, ...rest] = url.pathname
    .split("/")
    .slice(1);
  if (
    prefix !== site.prefix ||
    !make ||
    !model ||
    !stock ||
    !year ||
    rest.length > 1 ||
    (rest.length === 1 && rest[0] !== "")
  )
    return null;
  return `${site.origin}/${prefix}/${make}/${model}/#${stock}`;
}

export const UrgDonorLink = { modelCard } as const;
