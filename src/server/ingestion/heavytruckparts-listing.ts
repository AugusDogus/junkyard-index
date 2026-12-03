/**
 * The extent of one heavytruckparts.net catalog listing, read from the
 * listing's own pagination rather than from the store page counter.
 *
 * Since 2026-12-02 the store page's "Complete Vehicle - N" counter can sit one
 * below the paged listing: on 2026-12-03 Dutcher listed 596 distinct items in
 * both year orders against a counter of 595, and West Side listed 625 rows per
 * order (page 25 full, with Next to an empty page 26) against 624. The
 * counter omits an item; no row is duplicated. Next links follow the listing
 * (every full page links Next), but Last links follow the counter (every page
 * other than ceil(counter / 25) links Last to it). So each year order ends
 * where its own Next links stop, both orders must list the same number of
 * items, and the store counter and Last links are only a cross-check. Manager
 * decision 2026-12-03: a listing within one item of the counter is accepted
 * with a warning naming both counts and the last page; a larger difference is
 * rejected.
 */

/**
 * The native catalog changed while the census read it: a count, page or
 * repeated item disagrees with another read of the same catalog. A fresh
 * census can pass, so the connector rejects it as transient. Plain errors
 * (ownership, structure, quality, store count) stay deterministic.
 */
export class HtpCensusDrift extends Error {
  readonly tag = "HtpCensusDrift";
}

export type HtpDirection = "DESC" | "ASC";
/** A catalog page URL for one year order. Throws for pages the query cannot have. */
export type HtpPageUrl = (direction: HtpDirection, page: number) => string;
/** One parsed catalog page and the pagination it published. */
export type HtpListingPage = {
  direction: HtpDirection;
  page: number;
  /** Whether the page links Next to the following page. */
  next: boolean;
  /** The page its Last link targets, or null without one. */
  last: number | null;
  records: readonly unknown[];
};
export type HtpListingExtent = { items: number; warning: string | null };

const PAGE_SIZE = 25;
/** How far the listing may differ from the store page counter. */
const STORE_TOLERANCE = 1;

function pageNumber(url: (page: number) => string, href: string) {
  for (let n = 1; n <= 80; n++) {
    let candidate: string;
    try {
      candidate = url(n);
    } catch {
      continue;
    }
    if (candidate === href) return n;
  }
  return null;
}
function tolerance(label: string, store: number, listing: string) {
  return new Error(
    `${label} store page counts ${store} items, but the listing holds ${listing}; only a ${STORE_TOLERANCE}-item difference is tolerated`,
  );
}

/**
 * Checks one page's Next and Last links against its card count, and returns
 * the pagination it published. Pages before the end hold 25 items and link
 * Next to the following page; the page without Next ends its year order, and
 * may be empty only after a full page. A Last link must target another page
 * of the same query; it follows the store counter, so `extent` checks it once
 * the closing store read confirms that counter.
 */
function controls(input: {
  label: string;
  direction: HtpDirection;
  page: number;
  items: number;
  store: number;
  anchors: readonly { href: string; text: string }[];
  url: HtpPageUrl;
}): Pick<HtpListingPage, "next" | "last"> {
  const { label, direction, page, items, store, anchors } = input;
  const url = (n: number) => input.url(direction, n);
  const links = (text: string) =>
    new Set(anchors.filter((a) => a.text === text).map((a) => a.href));
  const nexts = links("Next"),
    lasts = links("Last");
  const [nextHref] = nexts,
    [lastHref] = lasts;
  const nextPage =
    nexts.size === 1 && nextHref !== undefined
      ? pageNumber(url, nextHref)
      : null;
  if (nexts.size > 0 && nextPage !== page + 1)
    throw new Error(
      `${label} Next pagination disagrees with page ${page} at ${url(page)}: expected one link to page ${page + 1}`,
    );
  const last =
    lasts.size === 1 && lastHref !== undefined
      ? pageNumber(url, lastHref)
      : null;
  if (lasts.size > 0 && (last === null || last === page))
    throw new Error(
      `${label} Last pagination disagrees with page ${page} at ${url(page)}: expected one link to another page of this listing`,
    );
  const next = nexts.size > 0;
  if (items === 0 && page === 1)
    throw new Error(
      `${label} page 1 lists no items, though its store page counts ${store}`,
    );
  if (next && items !== PAGE_SIZE)
    throw new Error(
      `${label} page ${page} at ${url(page)} lists ${items} items and links Next; a page before the last must hold ${PAGE_SIZE}`,
    );
  return { next, last };
}

/** The next page to read: through DESC, then ASC, each until its Next stops. */
function next(
  pages: readonly HtpListingPage[],
): { direction: HtpDirection; page: number } | null {
  const prior = pages.at(-1);
  if (!prior) return { direction: "DESC", page: 1 };
  if (prior.next) return { direction: prior.direction, page: prior.page + 1 };
  return prior.direction === "DESC" ? { direction: "ASC", page: 1 } : null;
}

/** Whether `pages` is exactly the sequence `next` reads, with sound pages. */
function follows(pages: readonly HtpListingPage[]) {
  return pages.every((p, i) => {
    const expected = next(pages.slice(0, i));
    return (
      expected !== null &&
      p.direction === expected.direction &&
      p.page === expected.page &&
      (p.next
        ? p.records.length === PAGE_SIZE
        : p.records.length > 0 || p.page > 1)
    );
  });
}

/**
 * The item count both complete year orders list, from their own pagination
 * alone. Missing pages fail as structure; orders that list different counts
 * fail as catalog drift.
 */
function orders(pages: readonly HtpListingPage[], label: string) {
  if (!follows(pages) || next(pages) !== null)
    throw new Error(
      `${label} census lost a native page in one of its two year orders`,
    );
  const [desc, asc] = (["DESC", "ASC"] as const).map((direction) =>
    pages
      .filter((p) => p.direction === direction)
      .reduce((sum, p) => sum + p.records.length, 0),
  );
  if (desc === undefined || asc === undefined)
    throw new Error(`${label} census lost a year order`);
  if (desc !== asc)
    throw new HtpCensusDrift(
      `${label} year orders list ${desc} and ${asc} items`,
    );
  return desc;
}

/**
 * `orders`, cross-checked against the store counter. Run it only once a
 * closing store read matches `store`: a counter that moved during the census
 * is drift, but a counter that held and still sits more than one item from
 * the listing, or Last links that place its last page elsewhere, fail with
 * both counts for the day.
 */
function extent(
  pages: readonly HtpListingPage[],
  store: number,
  label: string,
  url: HtpPageUrl,
): HtpListingExtent {
  const items = orders(pages, label);
  // The counter's last page, within tolerance; Last links target it.
  const low = Math.max(1, Math.ceil((store - STORE_TOLERANCE) / PAGE_SIZE)),
    high = Math.ceil((store + STORE_TOLERANCE) / PAGE_SIZE);
  const stray = pages.find(
    (p) => p.last !== null && (p.last < low || p.last > high),
  );
  if (stray)
    throw new Error(
      `${label} Last pagination disagrees with the store count: ${stray.direction} page ${stray.page} at ${url(stray.direction, stray.page)} links Last to page ${stray.last}, but ${store} items within ${STORE_TOLERANCE} end on page ${low === high ? low : `${low} or ${high}`}`,
    );
  const end =
    pages.filter((p) => p.direction === "DESC" && p.records.length > 0).at(-1)
      ?.page ?? 1;
  const through = url("DESC", end);
  if (Math.abs(items - store) > STORE_TOLERANCE)
    throw tolerance(label, store, `${items} through ${through}`);
  return {
    items,
    warning:
      items === store
        ? null
        : `${label} store page counts ${store} items, but the listing holds ${items} through ${through}; accepted within the ${STORE_TOLERANCE}-item store count tolerance`,
  };
}

export const HtpListing = {
  PAGE_SIZE,
  controls,
  next,
  follows,
  orders,
  extent,
} as const;
