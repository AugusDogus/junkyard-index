import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { parseHtpCatalog, parseHtpStore } from "./heavytruckparts-catalog";
import {
  HtpCensusDrift,
  htpExtent,
  htpYearPlan,
  type HtpPage,
} from "./heavytruckparts-census";
import {
  HtpListing,
  type HtpListingPage,
  type HtpPageUrl,
} from "./heavytruckparts-listing";
import {
  HTP_SUPPLIERS,
  htpCatalogUrl,
  type HtpSupplier,
} from "./heavytruckparts-yard-metadata";
import { streamDutchersInventoryWithRequestGate } from "./dutchers-connector";
import { DutchersCursor } from "./dutchers-cursor";
import { parseDutchersCatalog, type DutchersPage } from "./dutchers-parser";
import { parseDutchersStore } from "./dutchers-scope";
import { dutchersRoster } from "./dutchers-snapshot";
import {
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  dutchersCatalogUrl,
} from "./dutchers-yard-metadata";
import { decodeResponseText } from "./ipullupull-response-text";

// 2026-12-03 15:38-15:44 UTC: one store read and one complete DESC and ASC
// enumeration each for Dutcher (fltpc=3987345) and West Side (fltpc=7641244),
// following each page's own Next link, at least 3 s apart. Store pages keep
// their full bytes; listing pages keep their exact search_result_div region
// in a minimal document shell.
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
const key = (code: string, direction: "DESC" | "ASC", n: number) =>
  `${code}-${direction}-${String(n).padStart(2, "0")}`;
function westside(): HtpSupplier {
  const s = HTP_SUPPLIERS.find((s) => s.code === "westside");
  if (!s) throw new Error("West Side supplier missing");
  return s;
}
const westsideUrl = (direction: "DESC" | "ASC", n: number) =>
  htpCatalogUrl(westside(), direction, n);

function dutcherPages(store: number): DutchersPage[] {
  return (["DESC", "ASC"] as const).flatMap((direction) =>
    Array.from({ length: 24 }, (_, i) =>
      parseDutchersCatalog(
        page(key("dutchers", direction, i + 1)),
        direction,
        i + 1,
        store,
      ),
    ),
  );
}
function westsidePages(store: number): HtpPage[] {
  return (["DESC", "ASC"] as const).flatMap((direction) =>
    Array.from({ length: 26 }, (_, i) =>
      parseHtpCatalog(
        page(key("westside", direction, i + 1)),
        westside(),
        direction,
        i + 1,
        store,
      ),
    ),
  );
}
/**
 * One year order as heavytruckparts.net renders it: Next on every full page,
 * and Last to the store counter's last page from every other page. This
 * reproduces the saved pages (see the first test below), where Next follows
 * the listing and Last follows the counter.
 */
function rendered(
  counter: number,
  listing: number,
  url: HtpPageUrl,
  label: string,
): HtpListingPage[] {
  const end = Math.ceil(counter / 25),
    pages: HtpListingPage[] = [];
  for (let c = HtpListing.next(pages); c; c = HtpListing.next(pages)) {
    const { direction, page } = c,
      items = Math.max(0, Math.min(25, listing - (page - 1) * 25));
    pages.push({
      direction,
      page,
      records: Array.from({ length: items }, (_, i) => i),
      ...HtpListing.controls({
        label,
        direction,
        page,
        items,
        store: counter,
        anchors: [
          ...(items === 25
            ? [{ text: "Next", href: url(direction, page + 1) }]
            : []),
          ...(page === end
            ? []
            : [{ text: "Last", href: url(direction, end) }]),
        ],
        url,
      }),
    });
  }
  return pages;
}
const shape = (pages: readonly HtpListingPage[]) =>
  pages.map((p) => [p.direction, p.page, p.next, p.last, p.records.length]);
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("heavytruckparts.net listing extent", () => {
  test("2026-12-03 Dutcher lists 596 distinct items in both year orders while its store page counts 595", () => {
    const store = parseDutchersStore(page("dutchers-store"));
    expect(store).toBe(595);
    const pages = dutcherPages(store);
    expect(pages.at(-1)).toMatchObject({ page: 24, next: false, last: null });
    expect(pages.at(-1)?.records).toHaveLength(21);
    expect(HtpListing.next(pages)).toBeNull();
    expect(dutchersRoster(pages)).toHaveLength(596);
    expect(
      HtpListing.extent(pages, store, "Dutcher", dutchersCatalogUrl),
    ).toEqual({
      items: 596,
      warning: `Dutcher store page counts 595 items, but the listing holds 596 through ${dutchersCatalogUrl("DESC", 24)}; accepted within the 1-item store count tolerance`,
    });
  });

  test("2026-12-03 West Side page 25 is full with Next to an empty page 26, and its store page counts 624", () => {
    const s = westside();
    const store = parseHtpStore(page("westside-store"), s);
    expect(store).toBe(624);
    const pages = westsidePages(store);
    expect(pages.slice(23, 27).map((p) => [p.page, p.records.length])).toEqual([
      [24, 25],
      [25, 25],
      [26, 0],
      [1, 25],
    ]);
    expect(pages[24]).toMatchObject({ next: true, last: null });
    expect(pages[25]).toMatchObject({ next: false, last: 25 });
    expect(HtpListing.next(pages.slice(0, 25))).toEqual({
      direction: "DESC",
      page: 26,
    });
    expect(HtpListing.next(pages.slice(0, 26))).toEqual({
      direction: "ASC",
      page: 1,
    });
    expect(HtpListing.next(pages)).toBeNull();
    expect(htpExtent(s, pages, store)).toEqual({
      items: 625,
      warning: `HTP westside store page counts 624 items, but the listing holds 625 through ${westsideUrl("DESC", 25)}; accepted within the 1-item store count tolerance`,
    });
    // Both year orders agree; only the tied 2015 year still needs its fills.
    expect(htpYearPlan(s, pages)).toEqual([
      { kind: "year", year: "2015", direction: "DESC", count: 35 },
      { kind: "year", year: "2015", direction: "ASC", count: 35 },
    ]);
  });

  test("the next control follows West Side's own pagination through the empty page", () => {
    const s = westside(),
      read: HtpPage[] = [];
    for (let c = HtpListing.next(read); c; c = HtpListing.next(read))
      read.push(
        parseHtpCatalog(
          page(key("westside", c.direction, c.page)),
          s,
          c.direction,
          c.page,
          624,
        ),
      );
    expect(read).toHaveLength(52);
    expect(HtpListing.follows(read)).toBe(true);
  });

  test("Next follows the listing and Last follows the store counter on the saved pages", () => {
    expect(shape(rendered(624, 625, westsideUrl, "HTP westside"))).toEqual(
      shape(westsidePages(624)),
    );
    expect(shape(rendered(595, 596, dutchersCatalogUrl, "Dutcher"))).toEqual(
      shape(dutcherPages(595)),
    );
  });

  test("a listing one item past a counter on a page boundary ends on its own extra page", () => {
    // Counter 625, listing 626: page 26 holds 1 item, has no Next and links
    // Last back to page 25, as every earlier page does.
    const pages = rendered(625, 626, westsideUrl, "HTP westside");
    expect(pages.slice(24, 26).map((p) => [p.page, p.next, p.last])).toEqual([
      [25, true, null],
      [26, false, 25],
    ]);
    expect(HtpListing.extent(pages, 625, "HTP westside", westsideUrl)).toEqual({
      items: 626,
      warning: `HTP westside store page counts 625 items, but the listing holds 626 through ${westsideUrl("DESC", 26)}; accepted within the 1-item store count tolerance`,
    });
    expect(
      HtpListing.extent(
        rendered(600, 601, dutchersCatalogUrl, "Dutcher"),
        600,
        "Dutcher",
        dutchersCatalogUrl,
      ).items,
    ).toBe(601);
  });

  test("a listing one item short of a counter across a page boundary ends at the empty page", () => {
    // Counter 626, listing 625: page 26 is the counter's last page, so it is
    // empty with no Last link.
    const over = rendered(626, 625, westsideUrl, "HTP westside");
    expect(over.slice(24, 26).map((p) => [p.page, p.next, p.last])).toEqual([
      [25, true, 26],
      [26, false, null],
    ]);
    expect(
      HtpListing.extent(over, 626, "HTP westside", westsideUrl).items,
    ).toBe(625);
    // Counter 601, listing 600: page 24 is full and links Next to an empty
    // page 25, which is the counter's last page.
    const short = rendered(601, 600, westsideUrl, "HTP westside");
    expect(short.slice(23, 25).map((p) => [p.page, p.next, p.last])).toEqual([
      [24, true, 25],
      [25, false, null],
    ]);
    expect(HtpListing.extent(short, 601, "HTP westside", westsideUrl)).toEqual({
      items: 600,
      warning: `HTP westside store page counts 601 items, but the listing holds 600 through ${westsideUrl("DESC", 24)}; accepted within the 1-item store count tolerance`,
    });
  });

  test("a listing more than one item from the store count rejects with both counts, not as catalog drift", () => {
    const dutcher = thrown(() =>
      HtpListing.extent(dutcherPages(593), 593, "Dutcher", dutchersCatalogUrl),
    );
    expect(dutcher).not.toBeInstanceOf(HtpCensusDrift);
    expect(dutcher).toHaveProperty(
      "message",
      `Dutcher store page counts 593 items, but the listing holds 596 through ${dutchersCatalogUrl("DESC", 24)}; only a 1-item difference is tolerated`,
    );
    // Reading the pages does not check the store count: a census only
    // compares the two once its closing store read shows the counter held.
    const pages = westsidePages(622);
    const west = thrown(() => htpExtent(westside(), pages, 622));
    expect(west).not.toBeInstanceOf(HtpCensusDrift);
    expect(west).toHaveProperty(
      "message",
      `HTP westside store page counts 622 items, but the listing holds 625 through ${westsideUrl("DESC", 25)}; only a 1-item difference is tolerated`,
    );
    expect(htpYearPlan(westside(), pages)).toHaveLength(2);
    // A Last link far from the counter rejects the same way.
    expect(() =>
      HtpListing.extent(
        rendered(700, 625, westsideUrl, "HTP westside"),
        624,
        "HTP westside",
        westsideUrl,
      ),
    ).toThrow(
      `HTP westside Last pagination disagrees with the store count: DESC page 1 at ${westsideUrl("DESC", 1)} links Last to page 28, but 624 items within 1 end on page 25`,
    );
  });

  test("year orders that list different item counts are drift, and a missing page is structural", () => {
    const pages = westsidePages(624);
    // ASC loses an item and so ends on its now short page 25.
    const shorter = pages
      .filter((p) => !(p.direction === "ASC" && p.page === 26))
      .map((p) =>
        p.direction === "ASC" && p.page === 25
          ? { ...p, next: false, records: p.records.slice(1) }
          : p,
      );
    const drift = thrown(() => htpExtent(westside(), shorter, 624));
    expect(drift).toBeInstanceOf(HtpCensusDrift);
    expect(drift).toHaveProperty(
      "message",
      "HTP westside year orders list 625 and 624 items",
    );
    const missing = thrown(() =>
      htpExtent(
        westside(),
        pages.filter((p) => p.page !== 10),
        624,
      ),
    );
    expect(missing).not.toBeInstanceOf(HtpCensusDrift);
    expect(missing).toHaveProperty(
      "message",
      "HTP westside census lost a native page in one of its two year orders",
    );
  });

  test("the Dutcher census replays the 2026-12-03 listing to a complete source with a store count warning", async () => {
    // Native donor scope from the saved November census; it is unchanged.
    const scope = z
      .array(z.string())
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./dutchers-test-fixtures/native.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      )[0];
    if (scope === undefined) throw new Error("Dutcher scope missing");
    const read = (url: string) => {
      if (url === DUTCHERS_SCOPE) return scope;
      if (url === DUTCHERS_STORE) return page("dutchers-store");
      for (const direction of ["DESC", "ASC"] as const)
        for (let n = 1; n <= 24; n++)
          if (url === dutchersCatalogUrl(direction, n))
            return page(key("dutchers", direction, n));
      throw new Error("Unexpected Dutcher URL " + url);
    };
    let cursor = DutchersCursor.initial();
    for (let i = 0; i < 20; i++) {
      const result = await Effect.runPromise(
        streamDutchersInventoryWithRequestGate(
          {
            startCursor: cursor,
            maxPages: 16,
            readPage: (url) => Effect.sync(() => read(url)),
            onBatch: () => Effect.void,
          },
          (request) => request,
        ),
      );
      if (result.status === "complete") {
        expect(result.accounting.recordsProcessed).toBe(596);
        expect(result.warnings[0]).toBe(
          `Dutcher store page counts 595 items, but the listing holds 596 through ${dutchersCatalogUrl("DESC", 24)}; accepted within the 1-item store count tolerance`,
        );
        return;
      }
      cursor = result.cursor;
    }
    throw new Error("Dutcher replay did not complete");
  }, 15_000);
});
