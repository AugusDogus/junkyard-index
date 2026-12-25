import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import {
  heavyTruckPartsDivs,
  heavyTruckPartsDocument,
} from "./heavytruckparts-html";
import {
  HTP_MAKE_SLUG,
  HTP_MAX_PAGE,
  htpListingUrl,
  htpSliceUrl,
  htpStoreUrl,
  type HtpSliceQuery,
  type HtpStoreRef,
} from "./heavytruckparts-yard-metadata";
import {
  HtpStoreCensus,
  type HtpCensusPage,
  type HtpRow,
  type HtpStoreSource,
} from "./heavytruckparts-store-census";
import {
  decodeResponseText,
  type ResponseTextDecoding,
} from "./ipullupull-response-text";

/**
 * Live GETs of 2026-12-09, 18:33-19:50 UTC, one at a time and at least 3 s
 * apart: the three SortBy listings that stop after the top pagination, and
 * unsorted listing and year slice pages of Rydemore, West Side, Dutcher and
 * C&S, with their store pages. Store and truncated pages keep their full
 * bytes; listing and slice pages keep their exact search_result_div region
 * in a minimal document shell. Bytes are stored as latin1 text.
 */
const dec9 = z
  .object({
    capturedAt: z.string(),
    pages: z.record(z.object({ url: z.string(), latin1: z.string() }).strict()),
  })
  .strict()
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/unsorted-2026-12-09.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
function dec9Entry(key: string) {
  const entry = dec9.pages[key];
  if (entry === undefined) throw new Error("Missing 2026-12-09 page " + key);
  return entry;
}
/** The URL a 2026-12-09 page was read from. */
export const htpDec9Url = (key: string) => dec9Entry(key).url;
/** A 2026-12-09 page, decoded as its source's client decodes it. */
export function htpDec9(key: string, decoding: ResponseTextDecoding) {
  return decodeResponseText(
    Buffer.from(dec9Entry(key).latin1, "latin1"),
    decoding,
  );
}
/** The 2026-12-09 page read from `url`, or null when none was saved. */
export function htpDec9At(url: string, decoding: ResponseTextDecoding) {
  const key = Object.keys(dec9.pages).find((k) => dec9.pages[k]?.url === url);
  return key === undefined ? null : htpDec9(key, decoding);
}

/**
 * A saved SortBy=year page as the unsorted listing page it stands for: the
 * same cards, with Next and Last links to the unsorted listing. Before
 * 2026-12-05 the census read these orders, so they hold real cards and real
 * pagination, including their tie repeats and skips.
 */
export function htpUnsorted(raw: string) {
  return raw
    .replaceAll("&amp;SortBy=year&amp;Order=asc", "")
    .replaceAll("&amp;SortBy=year", "");
}

type Row = HtpRow;
function make(row: Row) {
  const segment = new URL(row.url).pathname.split("/")[2] ?? "";
  return HTP_MAKE_SLUG.test(segment) ? segment : null;
}
const href = (url: string) => url.replaceAll("&", "&amp;");
const link = (text: string, url: string): [string, string] => [text, url];
/** A native results page: pagination, then cards, or the no-matches control. */
function render(cards: readonly string[], links: readonly [string, string][]) {
  const pagination = links
    .map(([text, url]) => `<a href='${href(url)}'>${text}</a>`)
    .join("&nbsp;");
  const body = cards.length
    ? cards.join("\n")
    : "<div style='margin-left:auto; margin-right:auto;'><span class='bigtitle'>Sorry, no matches were found for: .</span></div>";
  return `<!DOCTYPE html><html><body><div class="search_result_div"><span class='mainbigbold'>${pagination}</span>\n${body}\n</div></body></html>`;
}

/**
 * A heavytruckparts.net store for offline replays. The store page and the
 * unsorted listing pages are given; year slices are built from the real
 * cards those and `extra` pages hold, sorted by item id, 25 to a page, with
 * Next from every full page and Last from every page before the last, as the
 * site renders them.
 */
export function htpTestSite(input: {
  ref: HtpStoreRef;
  store: string;
  listing: readonly string[];
  extra?: readonly string[];
  cards: (region: string) => Row[];
}) {
  const cards = new Map<string, { html: string; row: Row }>();
  for (const raw of [...input.listing, ...(input.extra ?? [])]) {
    const [region] = heavyTruckPartsDivs(
      heavyTruckPartsDocument(raw),
      "search_result_div",
    );
    if (region === undefined) throw new Error("Saved page lacks its region");
    const rows = input.cards(region),
      html = heavyTruckPartsDivs(region, "product");
    if (rows.length !== html.length)
      throw new Error("Saved page cards and rows disagree");
    rows.forEach((row, i) => {
      const card = html[i];
      if (card !== undefined) cards.set(row.id, { html: card, row });
    });
  }
  const slice = (query: HtpSliceQuery, page: number) => {
    const rows = [...cards.values()]
      .filter(({ row }) => {
        const year = Number(row.year);
        return (
          /^\d{4}$/.test(row.year) &&
          year >= query.start &&
          year <= query.end &&
          (query.make === null || make(row) === query.make)
        );
      })
      .sort((a, b) => a.row.id.localeCompare(b.row.id));
    const last = Math.max(1, Math.ceil(rows.length / 25)),
      shown = rows.slice((page - 1) * 25, page * 25);
    return render(
      shown.map((c) => c.html),
      [
        ...(shown.length === 25
          ? [link("Next", htpSliceUrl(input.ref, query, page + 1))]
          : []),
        ...(page < last
          ? [link("Last", htpSliceUrl(input.ref, query, last))]
          : []),
      ],
    );
  };
  const respond = (url: string): string | null => {
    if (url === htpStoreUrl(input.ref)) return input.store;
    for (let page = 1; page <= HTP_MAX_PAGE; page++) {
      if (url === htpListingUrl(input.ref, page))
        return input.listing[page - 1] ?? null;
      const query = /[?&]year_start=(\d{4})&year_end=(\d{4})/.exec(url),
        segment = /\/search\/([^/]+)\/Any\//.exec(url)?.[1];
      if (!query || segment === undefined) continue;
      const q = {
        start: Number(query[1]),
        end: Number(query[2]),
        make: segment === "Any" ? null : segment,
      };
      if (url === htpSliceUrl(input.ref, q, page)) return slice(q, page);
    }
    return null;
  };
  // The site never changes, so each URL is matched and rendered once.
  const responses = new Map<string, string | null>();
  return {
    cards,
    read(url: string): string | null {
      let response = responses.get(url);
      if (response === undefined) {
        response = respond(url);
        responses.set(url, response);
      }
      return response;
    },
  };
}

/** Reads a store census page by page, as the connectors do, until it is complete. */
export function htpReadCensus<R extends HtpRow>(
  source: HtpStoreSource<R>,
  read: (url: string) => string,
): HtpCensusPage<R>[] {
  const pages: HtpCensusPage<R>[] = [];
  for (
    let target = HtpStoreCensus.next(pages, source);
    target;
    target = HtpStoreCensus.next(pages, source)
  )
    pages.push(
      HtpStoreCensus.parse(
        read(HtpStoreCensus.url(source, target)),
        source,
        target,
      ),
    );
  return pages;
}

// Original November 2026 responses of the marketplace suppliers, both year
// orders per supplier. A lossless line dictionary keeps shared page chrome
// once, including scripts.
const native = z
  .object({
    chunks: z.array(z.string()),
    pages: z.record(z.array(z.number().int().nonnegative())),
  })
  .strict()
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/native.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
/** The original bytes of a saved November response. */
export function htpNativeBytes(key: string): Buffer {
  const parts = native.pages[key];
  if (parts === undefined) throw new Error("Missing saved response " + key);
  return Buffer.concat(
    parts.map((index) => {
      const chunk = native.chunks[index];
      if (chunk === undefined) throw new Error("Invalid fixture line " + index);
      return Buffer.from(chunk, "base64");
    }),
  );
}
const nativeText = new Map<string, string>();
/** A saved November response, decoded exactly as the HTP client decodes it. */
export function htpNative(key: string): string {
  const cached = nativeText.get(key);
  if (cached !== undefined) return cached;
  const raw = decodeResponseText(htpNativeBytes(key), HTP_TEXT_DECODING);
  nativeText.set(key, raw);
  return raw;
}
/**
 * A marketplace supplier's November store as an unsorted test site: its DESC
 * order as the listing, and year slices from the cards of both orders.
 */
export function htpNativeSite(
  s: HtpStoreRef & { code: string },
  cards: (region: string) => HtpRow[],
) {
  const pages = (direction: "desc" | "asc") => {
    const out: string[] = [];
    for (let n = 1; native.pages[`${s.code}-${direction}-${n}`]; n++)
      out.push(htpNative(`${s.code}-${direction}-${n}`));
    return out;
  };
  return htpTestSite({
    ref: s,
    store: htpNative(s.code + "-store"),
    listing: pages("desc").map(htpUnsorted),
    extra: pages("asc"),
    cards,
  });
}
