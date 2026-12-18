import { z } from "zod";
import { inventoryHtmlAttribute } from "./inventory-html";
import {
  heavyTruckPartsAnchors,
  heavyTruckPartsDivs,
  heavyTruckPartsDocument,
  heavyTruckPartsHtmlDiagnostics,
  heavyTruckPartsText,
} from "./heavytruckparts-html";
import {
  HtpCensusDrift,
  HtpListing,
  type HtpListingExtent,
} from "./heavytruckparts-listing";
import {
  HTP_MAKE_SLUG,
  HTP_MAX_PAGE,
  HTP_YEAR_CEILING,
  HTP_YEAR_FLOOR,
  htpListingUrl,
  htpSliceUrl,
  type HtpSliceQuery,
  type HtpStoreRef,
} from "./heavytruckparts-yard-metadata";

/**
 * The census of one supplier store on heavytruckparts.net, shared by the
 * HeavyTruckParts marketplace, Dutcher and C&S sources.
 *
 * Since 2026-12-05 any SortBy control truncates the listing (see
 * `HtpListing`), so the census reads only unsorted queries: the store's
 * listing, then year slices (`year_start`/`year_end`, optionally one make).
 *
 * Unsorted offset pages are not a stable enumeration. On 2026-12-09 two reads
 * of each page returned the same order, yet West Side item 149043 sat on both
 * listing pages 1 and 2, its 2016 slice repeated item 147912 on pages 1 and
 * 2, and C&S's 64-row listing held only 57 distinct items. A page always
 * holds 25 rows before the last, so a query's row count is its item count,
 * but its distinct items may fall short by its repeats. So:
 *
 * - The listing's row count is the extent, cross-checked against the store
 *   counter within `HtpListing.storeTolerance`.
 * - Year slices partition the model years 1000-9999, seeded from the
 *   listing's own years so most fit one page. Each slice is read through its
 *   own Next links, and must hold exactly as many distinct items, across the
 *   listing and every slice read so far, as its rows. A slice that falls
 *   short splits around its median year, or into one slice per make for a
 *   single year.
 * - A single year still short after its make slices is read again through
 *   overlapping two-year windows, whose page boundaries fall at other
 *   offsets, and fails if it still falls short.
 * - The census holds as many distinct items as the listing has rows, and
 *   every dated item falls in exactly one reconciled slice. A row with no
 *   four-digit year can only come from the listing; it stays a row for the
 *   source's quality guard.
 *
 * Every comparison is on item sets and counts, never on page order, so two
 * reads that order the listing differently reconcile the same way.
 */

/** A native row: its item id, item URL and the model year its title leads with. */
export type HtpRow = { id: string; url: string; year: string };
/** One supplier store, and how its cards parse. */
export type HtpStoreSource<R extends HtpRow> = HtpStoreRef & {
  label: string;
  cards: (region: string) => R[];
};
export type HtpTarget =
  | { kind: "listing"; page: number }
  | { kind: "slice"; query: HtpSliceQuery; page: number };
/** One parsed page: of the unsorted listing when `slice` is null, else of that slice. */
export type HtpCensusPage<R> = {
  slice: HtpSliceQuery | null;
  page: number;
  next: boolean;
  last: number | null;
  records: R[];
};

/** A seeded multi-year slice holds at most this many listing items, so most fit one page. */
const SEED_ITEMS = 20;

const sliceSchema = z
  .object({
    start: z.number().int().min(HTP_YEAR_FLOOR).max(HTP_YEAR_CEILING),
    end: z.number().int().min(HTP_YEAR_FLOOR).max(HTP_YEAR_CEILING),
    make: z.string().regex(HTP_MAKE_SLUG).nullable(),
  })
  .strict();
function pageSchema<S extends z.ZodTypeAny>(record: S) {
  return z
    .object({
      slice: sliceSchema.nullable(),
      page: z.number().int().min(1).max(HTP_MAX_PAGE),
      next: z.boolean(),
      last: z.number().int().min(1).max(HTP_MAX_PAGE).nullable(),
      records: z.array(record).max(HtpListing.PAGE_SIZE),
    })
    .strict();
}

function url<R extends HtpRow>(source: HtpStoreSource<R>, target: HtpTarget) {
  return target.kind === "listing"
    ? htpListingUrl(source, target.page)
    : htpSliceUrl(source, target.query, target.page);
}
const sameQuery = (a: HtpSliceQuery, b: HtpSliceQuery) =>
  a.start === b.start && a.end === b.end && a.make === b.make;
const describe = (q: HtpSliceQuery) =>
  `${q.start === q.end ? `year ${q.start}` : `years ${q.start}-${q.end}`}${q.make === null ? "" : ` make ${q.make}`}`;

/** The make path segment of a row's native item URL, or null when no make slice can query it. */
function rowMake(row: HtpRow) {
  const make = new URL(row.url).pathname.split("/")[2] ?? "";
  return HTP_MAKE_SLUG.test(make) && make !== "Any" ? make : null;
}
function rowYear(row: HtpRow) {
  const year = Number(row.year);
  return /^\d{4}$/.test(row.year) &&
    year >= HTP_YEAR_FLOOR &&
    year <= HTP_YEAR_CEILING
    ? year
    : null;
}
function inQuery(row: HtpRow, q: HtpSliceQuery) {
  const year = rowYear(row);
  return (
    year !== null &&
    year >= q.start &&
    year <= q.end &&
    (q.make === null || rowMake(row) === q.make)
  );
}

/** The native control an empty query renders in place of cards. */
function noMatches(region: string) {
  const titles = [...region.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/gi)]
    .filter((m) => inventoryHtmlAttribute(m[1] ?? "", "class") === "bigtitle")
    .map((m) => heavyTruckPartsText(m[2] ?? ""));
  return (
    titles.length === 1 && titles[0] === "Sorry, no matches were found for: ."
  );
}

/**
 * One listing or slice page. A truncated document, a repeated card, or
 * pagination that disagrees with the cards fails. The listing's page 1 must
 * list items; a slice's page 1 may be empty only with the native no-matches
 * control.
 */
function parse<R extends HtpRow>(
  raw: string,
  source: HtpStoreSource<R>,
  target: HtpTarget,
): HtpCensusPage<R> {
  const html = heavyTruckPartsDocument(raw),
    regions = heavyTruckPartsDivs(html, "search_result_div"),
    region = regions[0];
  const at = url(source, target);
  if (regions.length !== 1 || region === undefined)
    throw new Error(
      `${source.label} inventory region at ${at} is missing or repeated (regions=${regions.length}, ${heavyTruckPartsHtmlDiagnostics(html)})`,
    );
  const records = source.cards(region);
  if (new Set(records.map((r) => r.id)).size !== records.length)
    throw new Error(`${source.label} page ${at} repeats an item`);
  const controls = HtpListing.controls({
    label: source.label,
    page: target.page,
    items: records.length,
    anchors: heavyTruckPartsAnchors(region),
    url: (page) => url(source, { ...target, page }),
  });
  if (records.length === 0 && target.page === 1) {
    if (target.kind === "listing")
      throw new Error(
        `${source.label} listing page 1 at ${at} lists no items, though the store page counts some`,
      );
    if (!noMatches(region))
      throw new Error(
        `${source.label} slice page ${at} lists no items and lacks the native no-matches control`,
      );
  }
  if (target.kind === "slice") {
    const stray = records.find((r) => !inQuery(r, target.query));
    if (stray)
      throw new Error(
        `${source.label} slice ${at} lists item ${stray.id} of year ${JSON.stringify(stray.year)} outside ${describe(target.query)}`,
      );
  }
  return {
    slice: target.kind === "slice" ? target.query : null,
    page: target.page,
    ...controls,
    records,
  };
}

/**
 * Slices covering 1000-9999 from the listing's own year counts. A year with
 * more than `SEED_ITEMS` listed items is its own slice.
 */
function seed(rows: Iterable<HtpRow>): HtpSliceQuery[] {
  const counts = new Map<number, number>();
  for (const row of rows) {
    const year = rowYear(row);
    if (year !== null) counts.set(year, (counts.get(year) ?? 0) + 1);
  }
  const slices: HtpSliceQuery[] = [];
  let start = HTP_YEAR_FLOOR,
    items = 0;
  for (let year = HTP_YEAR_FLOOR; year <= HTP_YEAR_CEILING; year++) {
    const n = counts.get(year) ?? 0;
    if (n > SEED_ITEMS) {
      if (start < year) slices.push({ start, end: year - 1, make: null });
      slices.push({ start: year, end: year, make: null });
      start = year + 1;
      items = 0;
    } else if (items + n > SEED_ITEMS) {
      slices.push({ start, end: year - 1, make: null });
      start = year;
      items = n;
    } else items += n;
  }
  if (start <= HTP_YEAR_CEILING)
    slices.push({ start, end: HTP_YEAR_CEILING, make: null });
  return slices;
}

type Node = { query: HtpSliceQuery; count: number; refined: boolean };
/**
 * One query the census reads. A partition slice covers its years exactly
 * once; a probe only adds items, through page boundaries at other offsets;
 * a check reads nothing and requires a split year to reconcile.
 */
type Step =
  | { kind: "partition"; query: HtpSliceQuery }
  | { kind: "probe"; query: HtpSliceQuery }
  | { kind: "check"; query: HtpSliceQuery; count: number; probed: boolean };
type Walk<R> =
  | { next: HtpTarget }
  | {
      next: null;
      listing: HtpCensusPage<R>[];
      rows: Map<string, R>;
      nodes: Node[];
    };

function addRow<R extends HtpRow>(label: string, rows: Map<string, R>, row: R) {
  const prior = rows.get(row.id);
  if (prior && JSON.stringify(prior) !== JSON.stringify(row))
    throw new HtpCensusDrift(`${label} item ${row.id} changed between reads`);
  rows.set(row.id, row);
}
const union = (rows: Map<string, HtpRow>, q: HtpSliceQuery) =>
  [...rows.values()].filter((r) => inQuery(r, q)).length;
const range = (start: number, end: number): HtpSliceQuery[] =>
  start <= end ? [{ start, end, make: null }] : [];
/**
 * Splits a multi-year slice around the median year the census has read in
 * it, so each part holds about half its items and empty placeholder years
 * stay inside a part rather than costing reads of their own. When every item
 * read is of one year, that year becomes its own part.
 */
function split(rows: Map<string, HtpRow>, q: HtpSliceQuery) {
  const years = [...rows.values()]
    .filter((r) => inQuery(r, q))
    .flatMap((r) => rowYear(r) ?? [])
    .sort((a, b) => a - b);
  const middle = years[Math.floor((years.length - 1) / 2)] ?? q.start;
  if (years[0] === years.at(-1))
    return [
      ...range(q.start, middle - 1),
      ...range(middle, middle),
      ...range(middle + 1, q.end),
    ];
  const cut = Math.min(middle, q.end - 1);
  return [...range(q.start, cut), ...range(cut + 1, q.end)];
}

/**
 * Replays the census from its pages: the listing through its own Next links,
 * then each slice in the order the listing seeds and the slices refine. Any
 * page out of that order fails as structure; another read of an item that
 * differs is drift.
 */
function walk<R extends HtpRow>(
  pages: readonly HtpCensusPage<R>[],
  source: HtpStoreSource<R>,
): Walk<R> {
  const { label } = source;
  const lost = () =>
    new Error(`${label} census lost its exact native page frontier`);
  let i = 0;
  const listing: HtpCensusPage<R>[] = [];
  for (let page = pages[i]; page?.slice === null; page = pages[i]) {
    listing.push(page);
    i++;
  }
  if (!HtpListing.follows(listing)) throw lost();
  const listed = HtpListing.next(listing);
  if (listed !== null) {
    if (i !== pages.length) throw lost();
    return { next: { kind: "listing", page: listed } };
  }
  if (!listing[0]?.records.length)
    throw new Error(`${label} listing page 1 lists no items`);
  const rows = new Map<string, R>();
  for (const row of listing.flatMap((p) => p.records)) addRow(label, rows, row);
  const pending: Step[] = seed(rows.values()).map((query) => ({
      kind: "partition",
      query,
    })),
    nodes: Node[] = [];
  for (let step = pending.shift(); step; step = pending.shift()) {
    const q = step.query;
    const at = (page: number) => htpSliceUrl(source, q, page);
    if (step.kind === "check") {
      const seen = union(rows, q);
      // More items than counted is turnover, which `census` reports.
      if (seen >= step.count) continue;
      if (step.probed)
        throw new Error(
          `${label} ${describe(q)} lists ${step.count} items at ${at(1)}, but its make slices, overlapping year windows and the listing show ${seen}`,
        );
      // The year's own pages repeated one item and skipped another, and no
      // make slice holds it (its make was never read). Two-year windows put
      // the year's page boundaries at other offsets.
      pending.unshift(
        ...[
          ...range(Math.max(HTP_YEAR_FLOOR, q.start - 1), q.start),
          ...range(q.start, Math.min(HTP_YEAR_CEILING, q.start + 1)),
        ]
          .filter((w) => w.start < w.end)
          .map((query): Step => ({ kind: "probe", query })),
        { ...step, probed: true },
      );
      continue;
    }
    const chain: HtpCensusPage<R>[] = [];
    for (let page = pages[i]; page; page = pages[i]) {
      if (!page.slice || !sameQuery(page.slice, q)) break;
      chain.push(page);
      i++;
      if (!page.next) break;
    }
    if (!HtpListing.follows(chain)) throw lost();
    const next = HtpListing.next(chain);
    if (next !== null) {
      if (i !== pages.length) throw lost();
      return { next: { kind: "slice", query: q, page: next } };
    }
    const count = HtpListing.lastLinks(chain, label, at, null);
    for (const row of chain.flatMap((p) => p.records)) {
      // A card filed under a slice its title year falls outside: the native
      // year and the card disagree, which a fresh census cannot fix.
      if (!inQuery(row, q))
        throw new Error(
          `${label} ${describe(q)} at ${at(1)} lists item ${row.id} of year ${JSON.stringify(row.year)}`,
        );
      addRow(label, rows, row);
    }
    if (step.kind === "probe") continue;
    const seen = union(rows, q);
    // A slice with no cards where the listing showed several fits a broken
    // query or changed card markup better than turnover, so it stays
    // deterministic. One listed item gone is a sale, which `census` reports
    // as drift once every slice is read, so a misfiled card fails first.
    if (count === 0 && seen > 1)
      throw new Error(
        `${label} ${describe(q)} lists no items at ${at(1)}, though the listing showed ${seen} of them`,
      );
    if (seen >= count || q.make !== null) {
      nodes.push({ query: q, count, refined: false });
      continue;
    }
    // Fewer distinct items than rows: the slice's own pages repeated one item
    // and skipped another. Narrower slices are read whole.
    nodes.push({ query: q, count, refined: true });
    if (q.start < q.end) {
      pending.unshift(
        ...split(rows, q).map((query): Step => ({ kind: "partition", query })),
      );
      continue;
    }
    const makes = new Set<string>();
    for (const row of rows.values()) {
      const make = inQuery(row, q) ? rowMake(row) : null;
      if (make !== null) makes.add(make);
    }
    pending.unshift(
      ...[...makes].sort().map(
        (make): Step => ({
          kind: "partition",
          query: { start: q.start, end: q.end, make },
        }),
      ),
      { kind: "check", query: q, count, probed: false },
    );
  }
  if (i !== pages.length) throw lost();
  return { next: null, listing, rows, nodes };
}

/** The next native page this census reads, or null once it is complete. */
function next<R extends HtpRow>(
  pages: readonly HtpCensusPage<R>[],
  source: HtpStoreSource<R>,
): HtpTarget | null {
  return walk(pages, source).next;
}

/**
 * Every item of a complete census, sorted by id, and the listing's row
 * count. The distinct items read must match the listing's rows, and every
 * item must fall in a slice that reconciled to its own rows.
 */
function census<R extends HtpRow>(
  pages: readonly HtpCensusPage<R>[],
  source: HtpStoreSource<R>,
): { records: R[]; items: number } {
  const { label } = source;
  const w = walk(pages, source);
  if (w.next !== null)
    throw new Error(
      `${label} census is incomplete; it still needs ${url(source, w.next)}`,
    );
  const items = HtpListing.rows(w.listing, label);
  for (const node of w.nodes) {
    const seen = union(w.rows, node.query);
    if (seen === node.count) continue;
    const message = `${label} ${describe(node.query)} lists ${node.count} items, but the census read ${seen} distinct items of it`;
    // More items than counted, or bisected halves that each reconciled while
    // their parent count does not, means the catalog moved between reads. A
    // year or make still short after its probes may be an item no read can
    // reach.
    throw seen > node.count ||
      (node.refined && node.query.start < node.query.end)
      ? new HtpCensusDrift(message)
      : new Error(message);
  }
  // Every node reconciled above. A single year split by make covers its items
  // as a whole, since overlapping windows may be what found an item of an
  // unread make. A row whose title leads with no four-digit year falls in no
  // slice. The listing showed it, so it stays a row for the quality guard.
  const leaves = w.nodes.filter(
    (n) => !n.refined || n.query.start === n.query.end,
  );
  for (const row of w.rows.values())
    if (rowYear(row) !== null && !leaves.some((n) => inQuery(row, n.query)))
      throw new Error(
        `${label} item ${row.id} has model year ${JSON.stringify(row.year)}, which no reconciled year slice covers`,
      );
  if (w.rows.size !== items) {
    const message = `${label} census read ${w.rows.size} distinct items, but its listing holds ${items} rows`;
    throw w.rows.size > items
      ? new HtpCensusDrift(message)
      : new Error(message);
  }
  return {
    records: [...w.rows.values()].sort((a, b) => a.id.localeCompare(b.id)),
    items,
  };
}

/**
 * The listing's extent against the store counter; see `HtpListing.extent`.
 * Run it only once a closing store read matches `store`.
 */
function extent<R extends HtpRow>(
  pages: readonly HtpCensusPage<R>[],
  store: number,
  source: HtpStoreSource<R>,
): HtpListingExtent {
  return HtpListing.extent(
    pages.filter((p) => p.slice === null),
    store,
    source.label,
    (page) => htpListingUrl(source, page),
  );
}

export const HtpStoreCensus = {
  pageSchema,
  url,
  parse,
  next,
  census,
  extent,
} as const;
