import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { htpRecordParser, parseHtpStore } from "./heavytruckparts-catalog";
import {
  heavyTruckPartsAnchors,
  heavyTruckPartsDivs,
  heavyTruckPartsDocument,
} from "./heavytruckparts-html";
import {
  HtpCensusDrift,
  HtpListing,
  type HtpListingPage,
  type HtpPageUrl,
} from "./heavytruckparts-listing";
import {
  HTP_SUPPLIERS,
  htpListingUrl,
  type HtpStoreRef,
  type HtpSupplier,
} from "./heavytruckparts-yard-metadata";
import { DUTCHERS_SOURCE } from "./dutchers-parser";
import { parseDutchersStore } from "./dutchers-scope";
import { DUTCHERS_STORE_REF } from "./dutchers-yard-metadata";
import { decodeResponseText } from "./ipullupull-response-text";

// 2026-12-03 15:38-15:44 UTC: one store read and one complete DESC and ASC
// enumeration each for Dutcher (fltpc=3987345) and West Side (fltpc=7641244),
// following each page's own Next link, at least 3 s apart. Store pages keep
// their full bytes; listing pages keep their exact search_result_div region
// in a minimal document shell. These SortBy=year orders were read before
// SortBy truncated (2026-12-05); each order is one complete listing whose
// pagination the unsorted listing shares.
const live = z
  .object({ capturedAt: z.string(), pages: z.record(z.string()) })
  .strict()
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/listing-extent-2026-12-03.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
function page(key: string): string {
  const body = live.pages[key];
  if (body === undefined) throw new Error("Missing 2026-12-03 page " + key);
  return decodeResponseText(Buffer.from(body), HTP_TEXT_DECODING);
}
// 2026-12-04: production run 0d1fc41e's West Side checkpoint (DESC 1-26 and
// ASC 1-23, read 07:00-07:16 UTC against a store count of 625), plus live
// GETs at 10:33-10:35 UTC, at least 3 s apart, of the store page (still 625),
// ASC pages 24-26 and the 2015 year fills. Listing pages keep their exact
// search_result_div region in a minimal document shell.
const dec4 = z
  .object({
    capturedAt: z.string(),
    checkpoint: z
      .object({
        run: z.string(),
        total: z.number(),
        pages: z.array(z.unknown()),
      })
      .strict(),
    pages: z.record(z.string()),
  })
  .strict()
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/listing-extent-2026-12-04.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
function dec4Page(key: string): string {
  const body = dec4.pages[key];
  if (body === undefined) throw new Error("Missing 2026-12-04 page " + key);
  return decodeResponseText(Buffer.from(body), HTP_TEXT_DECODING);
}
const key = (code: string, direction: "DESC" | "ASC", n: number) =>
  `${code}-${direction}-${String(n).padStart(2, "0")}`;
function westside(): HtpSupplier {
  const s = HTP_SUPPLIERS.find((s) => s.code === "westside");
  if (!s) throw new Error("West Side supplier missing");
  return s;
}
/** A saved year order's own page URLs. */
const order =
  (ref: HtpStoreRef, direction: "DESC" | "ASC"): HtpPageUrl =>
  (page) => {
    const url = htpListingUrl(ref, page);
    const sort = `&SortBy=year${direction === "ASC" ? "&Order=asc" : ""}`;
    return page > 1 ? url.replace("&page=", `${sort}&page=`) : url + sort;
  };
/** One page of a saved year order, with the pagination it published. */
function one(
  label: string,
  url: HtpPageUrl,
  cards: (region: string) => readonly unknown[],
  n: number,
  raw: string,
): HtpListingPage {
  const [region = ""] = heavyTruckPartsDivs(
    heavyTruckPartsDocument(raw),
    "search_result_div",
  );
  const records = cards(region);
  return {
    page: n,
    records,
    ...HtpListing.controls({
      label,
      page: n,
      items: records.length,
      anchors: heavyTruckPartsAnchors(region),
      url,
    }),
  };
}
/** One saved year order, read as a listing through its own Next links. */
function chain(
  label: string,
  ref: HtpStoreRef,
  cards: (region: string) => readonly unknown[],
  direction: "DESC" | "ASC",
  raw: (n: number) => string,
): HtpListingPage[] {
  const url = order(ref, direction),
    pages: HtpListingPage[] = [];
  for (let n = HtpListing.next(pages); n !== null; n = HtpListing.next(pages))
    pages.push(one(label, url, cards, n, raw(n)));
  return pages;
}
const westsideCards = (region: string) =>
  htpRecordParser(westside()).cards(region);
const westsidePages = (direction: "DESC" | "ASC") =>
  chain("HTP westside", westside(), westsideCards, direction, (n) =>
    page(key("westside", direction, n)),
  );
const dutcherPages = (direction: "DESC" | "ASC") =>
  chain("Dutcher", DUTCHERS_STORE_REF, DUTCHERS_SOURCE.cards, direction, (n) =>
    page(key("dutchers", direction, n)),
  );
const westsideUrl = order(westside(), "DESC");
const dutchersUrl = order(DUTCHERS_STORE_REF, "DESC");
/**
 * One listing as heavytruckparts.net renders it: Next on every full page,
 * and Last to the listing's last page from every other page. This reproduces
 * the saved pages (see the tests below), where Next and Last both follow the
 * listing. `end` overrides the Last target.
 */
function rendered(
  listing: number,
  url: HtpPageUrl,
  label: string,
  end = Math.ceil(listing / 25),
): HtpListingPage[] {
  const pages: HtpListingPage[] = [];
  for (let page = HtpListing.next(pages); page; page = HtpListing.next(pages)) {
    const items = Math.max(0, Math.min(25, listing - (page - 1) * 25));
    pages.push({
      page,
      records: Array.from({ length: items }, (_, i) => i),
      ...HtpListing.controls({
        label,
        page,
        items,
        anchors: [
          ...(items === 25 ? [{ text: "Next", href: url(page + 1) }] : []),
          ...(page === end ? [] : [{ text: "Last", href: url(end) }]),
        ],
        url,
      }),
    });
  }
  return pages;
}
const shape = (pages: readonly HtpListingPage[]) =>
  pages.map((p) => [p.page, p.next, p.last, p.records.length]);
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("heavytruckparts.net listing extent", () => {
  test("2026-12-03 Dutcher lists 596 items in each saved order while its store page counts 595", () => {
    const store = parseDutchersStore(page("dutchers-store"));
    expect(store).toBe(595);
    for (const direction of ["DESC", "ASC"] as const) {
      const pages = dutcherPages(direction);
      expect(pages.at(-1)).toMatchObject({ page: 24, next: false, last: null });
      expect(pages.at(-1)?.records).toHaveLength(21);
      expect(HtpListing.next(pages)).toBeNull();
      expect(HtpListing.rows(pages, "Dutcher")).toBe(596);
    }
    expect(
      HtpListing.extent(dutcherPages("DESC"), store, "Dutcher", dutchersUrl),
    ).toEqual({
      items: 596,
      warning: `Dutcher store page counts 595 items, but the listing holds 596 through ${dutchersUrl(24)}; accepted within the 12-item store count tolerance`,
    });
  });

  test("2026-12-03 West Side page 25 is full with Next to an empty page 26, and its store page counts 624", () => {
    const s = westside();
    const store = parseHtpStore(page("westside-store"), s);
    expect(store).toBe(624);
    const pages = westsidePages("DESC");
    expect(pages.slice(23).map((p) => [p.page, p.records.length])).toEqual([
      [24, 25],
      [25, 25],
      [26, 0],
    ]);
    expect(pages[24]).toMatchObject({ next: true, last: null });
    expect(pages[25]).toMatchObject({ next: false, last: 25 });
    expect(HtpListing.next(pages.slice(0, 25))).toBe(26);
    expect(HtpListing.next(pages)).toBeNull();
    expect(
      HtpListing.extent(pages, store, "HTP westside", westsideUrl),
    ).toEqual({
      items: 625,
      warning: `HTP westside store page counts 624 items, but the listing holds 625 through ${westsideUrl(25)}; accepted within the 13-item store count tolerance`,
    });
  });

  test("2026-12-04 West Side lists 627 items with Last to page 26, while its store page counts 625", () => {
    const s = westside();
    const store = parseHtpStore(dec4Page("westside-store"), s);
    expect(store).toBe(625);
    expect(dec4.checkpoint.total).toBe(store);
    const asc = order(s, "ASC");
    const saved = z
      .array(
        z
          .object({
            direction: z.enum(["DESC", "ASC"]),
            page: z.number(),
            next: z.boolean(),
            last: z.number().nullable(),
            records: z.array(z.unknown()),
          })
          .strict(),
      )
      .parse(dec4.checkpoint.pages);
    const pages: HtpListingPage[] = [
      ...saved
        .filter((p) => p.direction === "ASC")
        .map(({ direction: _d, ...p }) => p),
      ...[24, 25, 26].map((n) =>
        one(
          "HTP westside",
          asc,
          westsideCards,
          n,
          dec4Page(key("westside", "ASC", n)),
        ),
      ),
    ];
    expect(HtpListing.next(pages)).toBeNull();
    // Last follows the listing: ceil(627 / 25) = 26, not ceil(625 / 25) = 25.
    expect(new Set(pages.map((p) => p.last))).toEqual(new Set([26, null]));
    expect(shape(pages)).toEqual(shape(rendered(627, asc, "HTP westside")));
    expect(HtpListing.extent(pages, store, "HTP westside", asc)).toEqual({
      items: 627,
      warning: `HTP westside store page counts 625 items, but the listing holds 627 through ${asc(26)}; accepted within the 13-item store count tolerance`,
    });
  });

  test("Next and Last both follow the listing on the 2026-12-03 saved pages", () => {
    expect(shape(rendered(625, westsideUrl, "HTP westside"))).toEqual(
      shape(westsidePages("DESC")),
    );
    expect(shape(rendered(596, dutchersUrl, "Dutcher"))).toEqual(
      shape(dutcherPages("DESC")),
    );
  });

  test("a listing past a counter on a page boundary ends on its own extra page, with Last to either", () => {
    // Counter 625, listing 626: page 26 holds 1 item and has no Next. Every
    // earlier page links Last to page 26, as on 2026-12-04; a Last link to
    // the counter's page 25 fits the observed pages too.
    const pages = rendered(626, westsideUrl, "HTP westside");
    expect(pages.slice(24, 26).map((p) => [p.page, p.next, p.last])).toEqual([
      [25, true, 26],
      [26, false, null],
    ]);
    expect(HtpListing.extent(pages, 625, "HTP westside", westsideUrl)).toEqual({
      items: 626,
      warning: `HTP westside store page counts 625 items, but the listing holds 626 through ${westsideUrl(26)}; accepted within the 13-item store count tolerance`,
    });
    expect(
      HtpListing.extent(
        rendered(626, westsideUrl, "HTP westside", 25),
        625,
        "HTP westside",
        westsideUrl,
      ).items,
    ).toBe(626);
  });

  test("a listing short of a counter across a page boundary ends at the empty page", () => {
    // Counter 626, listing 625: page 25 is full and links Next to an empty
    // page 26. Last may target the listing's page 25 or the counter's 26.
    const over = rendered(625, westsideUrl, "HTP westside", 26);
    expect(over.slice(24, 26).map((p) => [p.page, p.next, p.last])).toEqual([
      [25, true, 26],
      [26, false, null],
    ]);
    expect(
      HtpListing.extent(over, 626, "HTP westside", westsideUrl).items,
    ).toBe(625);
    const short = rendered(600, westsideUrl, "HTP westside");
    expect(short.slice(23, 25).map((p) => [p.page, p.next, p.last])).toEqual([
      [24, true, null],
      [25, false, 24],
    ]);
    expect(HtpListing.extent(short, 601, "HTP westside", westsideUrl)).toEqual({
      items: 600,
      warning: `HTP westside store page counts 601 items, but the listing holds 600 through ${westsideUrl(24)}; accepted within the 13-item store count tolerance`,
    });
  });

  test("the store count tolerance is the larger of 5 items and 2% of the counter", () => {
    expect(
      [1, 45, 250, 251, 595, 600, 625, 1000].map(HtpListing.storeTolerance),
    ).toEqual([5, 5, 5, 6, 12, 12, 13, 20]);
  });

  test("a listing beyond the tolerance from the store count rejects with both counts, not as catalog drift", () => {
    // 596 - 583 = 13 items, past the 12-item tolerance for 583.
    const pages = dutcherPages("DESC");
    const dutcher = thrown(() =>
      HtpListing.extent(pages, 583, "Dutcher", dutchersUrl),
    );
    expect(dutcher).not.toBeInstanceOf(HtpCensusDrift);
    expect(dutcher).toHaveProperty(
      "message",
      `Dutcher store page counts 583 items, but the listing holds 596 through ${dutchersUrl(24)}; only a 12-item difference (the larger of 5 items and 2% of the store count) is tolerated`,
    );
    expect(HtpListing.extent(pages, 584, "Dutcher", dutchersUrl).items).toBe(
      596,
    );
    // A Last link to neither the listing's nor the counter's last page
    // rejects the same way.
    expect(() =>
      HtpListing.extent(
        rendered(625, westsideUrl, "HTP westside", 28),
        624,
        "HTP westside",
        westsideUrl,
      ),
    ).toThrow(
      `HTP westside Last pagination disagrees with the listing and the store count: page 1 at ${westsideUrl(1)} links Last to page 28, but 625 listed items end on page 25 and the counted items on page 25`,
    );
  });

  test("a missing page is structural", () => {
    const pages = westsidePages("DESC");
    expect(() =>
      HtpListing.rows(
        pages.filter((p) => p.page !== 10),
        "HTP westside",
      ),
    ).toThrow("HTP westside census lost a native page of its listing");
  });
});
