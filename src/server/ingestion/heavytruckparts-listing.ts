/**
 * The extent of one heavytruckparts.net catalog listing, read from the
 * listing's own pagination rather than from the store page counter.
 *
 * Since 2026-12-02 the store page's "Complete Vehicle - N" counter can lag
 * the paged listing: on 2026-12-03 Dutcher listed 596 distinct items in both
 * year orders against a counter of 595, and West Side listed 625 rows per
 * order (page 25 full, with Next to an empty page 26) against 624; on
 * 2026-12-04 West Side listed 627 against 625, and its roster reconciled 627
 * distinct items. The counter omits items; no row is duplicated. Next links
 * follow the listing (every full page links Next), and so do Last links: on
 * 2026-12-04 every West Side page linked Last to page 26 = ceil(627 / 25),
 * while ceil(625 / 25) = 25. So each year order ends where its own Next links
 * stop, both orders must list the same number of items, and the store counter
 * and Last links are only a cross-check. Manager decision 2026-12-04: the
 * listing is the authority; a listing within `storeTolerance` of the counter
 * is accepted with a warning naming both counts and the last page, and a
 * larger difference is rejected.
 *
 * Since 2026-12-05 every request with SortBy (year or make) stops right after
 * the top pagination: HTTP 200, no rows and no closing </html>. The unsorted
 * listing still renders, so it is now the only listing read, and the same
 * pagination rules hold for it: on 2026-12-09 West Side's store page counted
 * 627 and its unsorted page 1 linked Last to page 26, whose page held 2 items.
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

/** A listing page URL. Throws for pages the query cannot have. */
export type HtpPageUrl = (page: number) => string;
/** One parsed listing page and the pagination it published. */
export type HtpListingPage = {
  page: number;
  /** Whether the page links Next to the following page. */
  next: boolean;
  /** The page its Last link targets, or null without one. */
  last: number | null;
  records: readonly unknown[];
};
export type HtpListingExtent = { items: number; warning: string | null };

const PAGE_SIZE = 25;
/**
 * How far a listing may differ from a store page counter of `store` items:
 * the larger of 5 items and 2% of the counter, rounded up.
 */
function storeTolerance(store: number) {
  return Math.max(5, Math.ceil((store * 2) / 100));
}

function pageNumber(url: HtpPageUrl, href: string) {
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

/**
 * Checks one page's Next and Last links against its card count, and returns
 * the pagination it published. Pages before the end hold 25 items and link
 * Next to the following page; the page without Next ends the query, and may
 * be empty only after a full page. A Last link must target another page of
 * the same query; `extent` checks its target. Whether an empty page 1 is
 * acceptable depends on the query, so callers check that.
 */
function controls(input: {
  label: string;
  page: number;
  items: number;
  anchors: readonly { href: string; text: string }[];
  url: HtpPageUrl;
}): Pick<HtpListingPage, "next" | "last"> {
  const { label, page, items, anchors, url } = input;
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
      `${label} Last pagination disagrees with page ${page} at ${url(page)}: expected one link to another page of this query`,
    );
  const next = nexts.size > 0;
  if (next && items !== PAGE_SIZE)
    throw new Error(
      `${label} page ${page} at ${url(page)} lists ${items} items and links Next; a page before the last must hold ${PAGE_SIZE}`,
    );
  // The site links Next from every full page, even the last one, so a full
  // page without Next cannot be told from a query cut short.
  if (!next && items === PAGE_SIZE)
    throw new Error(
      `${label} page ${page} at ${url(page)} lists ${PAGE_SIZE} items without a Next link to page ${page + 1}`,
    );
  return { next, last };
}

/** The next page of one query: page 1, then each page its Next links to. */
function next(pages: readonly HtpListingPage[]): number | null {
  const prior = pages.at(-1);
  if (!prior) return 1;
  return prior.next ? prior.page + 1 : null;
}

/**
 * Whether `pages` is exactly the page chain `next` reads, with sound pages.
 * Only page 1 or a page after a full page may be empty; whether page 1 may
 * be empty is the query's concern.
 */
function follows(pages: readonly HtpListingPage[]) {
  return pages.every(
    (p, i) =>
      p.page === i + 1 &&
      (i === 0 || pages[i - 1]?.next === true) &&
      (!p.next || p.records.length === PAGE_SIZE),
  );
}

/**
 * The rows a complete query lists, from its own pagination alone. Offset
 * pages may repeat one item and skip another (see `HtpStoreCensus`), so this
 * counts rows, not distinct items. Every page but the last holds 25, so the
 * row count is the query's own item count.
 */
function rows(pages: readonly HtpListingPage[], label: string) {
  if (!follows(pages) || next(pages) !== null)
    throw new Error(`${label} census lost a native page of its listing`);
  return pages.reduce((sum, p) => sum + p.records.length, 0);
}

/**
 * Checks a complete query's Last links: each must target the query's own
 * last page, or `counted` when another count, such as the store counter, is
 * consistent with the observed pages.
 */
function lastLinks(
  pages: readonly HtpListingPage[],
  label: string,
  url: HtpPageUrl,
  counted: number | null,
) {
  const items = rows(pages, label),
    listed = Math.max(1, Math.ceil(items / PAGE_SIZE));
  const stray = pages.find(
    (p) => p.last !== null && p.last !== listed && p.last !== counted,
  );
  if (stray)
    throw new Error(
      `${label} Last pagination disagrees with the listing${counted === null ? "" : " and the store count"}: page ${stray.page} at ${url(stray.page)} links Last to page ${stray.last}, but ${items} listed items end on page ${listed}${counted === null ? "" : ` and the counted items on page ${counted}`}`,
    );
  return items;
}

/**
 * The unsorted listing's row count, cross-checked against the store counter.
 * Run it only once a closing store read matches `store`: a counter that
 * moved during the census is drift, but a counter that held and still sits
 * more than `storeTolerance` from the listing, or a Last link to neither the
 * listing's nor the counter's last page, fails with both counts for the day.
 */
function extent(
  pages: readonly HtpListingPage[],
  store: number,
  label: string,
  url: HtpPageUrl,
): HtpListingExtent {
  const items = lastLinks(
    pages,
    label,
    url,
    Math.max(1, Math.ceil(store / PAGE_SIZE)),
  );
  const end = pages.filter((p) => p.records.length > 0).at(-1)?.page ?? 1;
  const through = url(end);
  const tolerance = storeTolerance(store),
    counts = `${label} store page counts ${store} items, but the listing holds ${items} through ${through}`;
  if (Math.abs(items - store) > tolerance)
    throw new Error(
      `${counts}; only a ${tolerance}-item difference (the larger of 5 items and 2% of the store count) is tolerated`,
    );
  return {
    items,
    warning:
      items === store
        ? null
        : `${counts}; accepted within the ${tolerance}-item store count tolerance`,
  };
}

export const HtpListing = {
  PAGE_SIZE,
  storeTolerance,
  controls,
  next,
  follows,
  rows,
  lastLinks,
  extent,
} as const;
