import {
  HtpCensusDrift,
  htpFillMake,
  type HtpPage,
  type HtpYearFill,
  type HtpYearPage,
} from "./heavytruckparts-census";
import { HtpListing } from "./heavytruckparts-listing";
import { heavyTruckPartsParser } from "./heavytruckparts-parser";
import {
  heavyTruckPartsAnchors,
  heavyTruckPartsDivs,
  heavyTruckPartsDocument,
  heavyTruckPartsText,
} from "./heavytruckparts-html";
import {
  HTP_ORIGIN,
  htpCatalogUrl,
  htpYearMakeUrl,
  htpYearUrl,
  type HtpSupplier,
} from "./heavytruckparts-yard-metadata";

export function htpRecordParser(s: HtpSupplier) {
  return heavyTruckPartsParser({ ...s, attributes: "marketplace" });
}
export function parseHtpStore(raw: string, s: HtpSupplier): number {
  const html = heavyTruckPartsDocument(raw),
    text = heavyTruckPartsText(html);
  if (!s.storeClaims.every((claim) => text.includes(claim)))
    throw new Error(`HTP ${s.code} store identity or physical address changed`);
  const links = heavyTruckPartsAnchors(html).filter(
    (a) =>
      a.href ===
      `${HTP_ORIGIN}/search/Any/Any/Complete-Vehicle?fltpc=${s.supplier}&store=${s.store}`,
  );
  const total = Number(
    /^Complete Vehicle - (\d+)$/.exec(links[0]?.text ?? "")?.[1],
  );
  if (
    links.length !== 1 ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 2000
  )
    throw new Error(`HTP ${s.code} lacks a unique bounded store count`);
  return total;
}
/**
 * Whether `href` is this query's own URL for another native page. The URL
 * builders reject page numbers their query cannot have, so those never match.
 */
function otherPage(href: string, page: number, url: (page: number) => string) {
  const own = url(page);
  for (let n = 1; n <= 80; n++) {
    if (n === page) continue;
    let candidate: string;
    try {
      candidate = url(n);
    } catch {
      continue;
    }
    if (candidate === href && candidate !== own) return true;
  }
  return false;
}
function heavyTruckPartsRegion(raw: string, s: HtpSupplier) {
  const html = heavyTruckPartsDocument(raw),
    regions = heavyTruckPartsDivs(html, "search_result_div"),
    region = regions[0];
  if (regions.length !== 1 || !region)
    throw new Error(`HTP ${s.code} inventory region or page changed`);
  const records = htpRecordParser(s).cards(region);
  if (new Set(records.map((r) => r.id)).size !== records.length)
    throw new Error(`HTP ${s.code} page repeats an item`);
  return { region, records };
}
/**
 * A year-fill page. `extent` is the year's count from both year orders, or
 * "single-page" when the page must hold its whole query with no Next or Last
 * link.
 */
function nativeRecords(
  raw: string,
  s: HtpSupplier,
  page: number,
  extent: number | "single-page",
  url: (page: number) => string,
) {
  const { region, records } = heavyTruckPartsRegion(raw, s),
    total = extent === "single-page" ? records.length : extent,
    last = Math.ceil(total / 25);
  // A first page or make page with no cards fits changed card markup or a
  // broken query as well as turnover, so it stays deterministic.
  if (records.length === 0)
    throw new Error(
      extent === "single-page"
        ? `HTP ${s.code} make page ${url(page)} lists no items, though the year orders showed that make in that year`
        : `HTP ${s.code} page 1 lists no items, though its ${total} items need ${Math.min(25, total)}`,
    );
  if (page > last)
    throw new HtpCensusDrift(
      `HTP ${s.code} page ${page} is past the last page its ${total} items fill`,
    );
  // The site links Next from every full page (see `HtpListing`), so a year
  // fill whose last page holds exactly 25 items may also link Next to this
  // query's empty following page. Make fills stay strict: their URL has no
  // page, and 25 cards plus Next cannot be told from a truncated make page.
  const fullLastNext =
    extent !== "single-page" && page === last && records.length === 25
      ? url(page + 1)
      : null;
  for (const [label, expected] of [
    ["Next", page < last ? url(page + 1) : null],
    ["Last", page < last ? url(last) : null],
  ] as const) {
    const links = new Set(
      heavyTruckPartsAnchors(region)
        .filter((a) => a.text === label)
        .map((a) => a.href),
    );
    if (
      expected === null
        ? links.size === 0 ||
          (label === "Next" &&
            fullLastNext !== null &&
            links.size === 1 &&
            links.has(fullLastNext))
        : links.size === 1 && links.has(expected)
    )
      continue;
    const message = `HTP ${s.code} ${label} pagination disagrees with store count`;
    // Turnover moves the last page but keeps the link format: exactly one
    // link to another page of this same query. Anything else is structural.
    const [href] = links;
    throw links.size === 1 && href !== undefined && otherPage(href, page, url)
      ? new HtpCensusDrift(message)
      : new Error(message);
  }
  if (records.length !== Math.min(25, total - (page - 1) * 25))
    throw new HtpCensusDrift(
      `HTP ${s.code} page size changed: page ${page} lists ${records.length} items, but its ${total} items need ${Math.min(25, total - (page - 1) * 25)}`,
    );
  return records;
}
/**
 * A catalog page in one year order. Its own Next and Last links set the
 * listing's extent; `store` is the store page counter, checked within
 * `HtpListing.storeTolerance` (see `HtpListing`).
 */
export function parseHtpCatalog(
  raw: string,
  s: HtpSupplier,
  direction: "DESC" | "ASC",
  page: number,
  store: number,
): HtpPage {
  const { region, records } = heavyTruckPartsRegion(raw, s);
  return {
    direction,
    page,
    ...HtpListing.controls({
      label: `HTP ${s.code}`,
      direction,
      page,
      items: records.length,
      store,
      anchors: heavyTruckPartsAnchors(region),
      url: (d, p) => htpCatalogUrl(s, d, p),
    }),
    records,
  };
}
/**
 * Page 1 of a single-year query. The dual-sort year count bounds a whole-year
 * page; a make page must be complete on its own.
 */
export function parseHtpYearFill(
  raw: string,
  s: HtpSupplier,
  fill: HtpYearFill,
): HtpYearPage {
  return {
    year: fill.year,
    make: htpFillMake(fill),
    direction: fill.direction,
    records:
      fill.kind === "year"
        ? nativeRecords(raw, s, 1, fill.count, (p) =>
            htpYearUrl(s, fill.year, fill.direction, p),
          )
        : nativeRecords(raw, s, 1, "single-page", () =>
            htpYearMakeUrl(s, fill.year, fill.make),
          ),
  };
}
