import { describe, expect, test } from "bun:test";
import { CSTRUCK_SOURCE } from "./cstruck-parser";
import { parseCstruckStore } from "./cstruck-parser";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { htpStoreSource, parseHtpStore } from "./heavytruckparts-catalog";
import { HtpCensusDrift } from "./heavytruckparts-listing";
import {
  HtpStoreCensus,
  type HtpCensusPage,
  type HtpRow,
  type HtpStoreSource,
  type HtpTarget,
} from "./heavytruckparts-store-census";
import {
  htpDec9,
  htpDec9At,
  htpNativeSite,
  htpReadCensus,
} from "./heavytruckparts-test-site";
import {
  HTP_SUPPLIERS,
  htpListingUrl,
  htpSliceUrl,
  type HtpSupplier,
} from "./heavytruckparts-yard-metadata";
import { HTP_REJECTED_SUPPLIERS } from "./heavytruckparts-qualification-fixtures";

function supplier(code: string): HtpSupplier {
  const s = [...HTP_SUPPLIERS, ...HTP_REJECTED_SUPPLIERS].find(
    (s) => s.code === code,
  );
  if (!s) throw new Error("Missing supplier " + code);
  return s;
}
const live = (decoding: "utf-8-replace" | "utf-8-fatal") => (url: string) => {
  const raw = htpDec9At(url, decoding);
  if (raw === null) throw new Error("No 2026-12-09 page for " + url);
  return raw;
};
const ids = (pages: readonly HtpCensusPage<HtpRow>[]) =>
  pages.flatMap((p) => p.records.map((r) => r.id));
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}
const listing = (page: number): HtpTarget => ({ kind: "listing", page });
const slice = (
  start: number,
  end: number,
  page = 1,
  make: string | null = null,
): HtpTarget => ({ kind: "slice", query: { start, end, make }, page });
/** Reads a census whose `swap` replaces cards in the responses of chosen URLs. */
function swapped<R extends HtpRow>(
  source: HtpStoreSource<R>,
  read: (url: string) => string | null,
  swap: (url: string, raw: string) => string,
) {
  return htpReadCensus(source, (url) => {
    const raw = read(url);
    if (raw === null) throw new Error("No test site page for " + url);
    return swap(url, raw);
  });
}

const makeOf = (row: HtpRow) => new URL(row.url).pathname.split("/")[2] ?? "";
const byId = <R extends HtpRow>(rows: readonly R[]) =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));
/** The list with `repeated` shown in place of `missing`: one repeat, one skip. */
const swap = <R extends HtpRow>(rows: readonly R[], missing: R, repeated: R) =>
  rows.map((r) => (r.id === missing.id ? repeated : r));
function westsideTruth() {
  const s = supplier("westside"),
    source = htpStoreSource(s),
    site = htpNativeSite(s, source.cards);
  const pages = swapped(source, site.read, (_url, raw) => raw);
  return { source, truth: HtpStoreCensus.census(pages, source).records };
}
/**
 * A census over `truth` as the site paginates it: each query's items by id,
 * 25 to a page, Next from every full page and Last before the last, after
 * `shown` repeats or skips some of them.
 */
function model<R extends HtpRow>(
  source: HtpStoreSource<R>,
  truth: readonly R[],
  shown: (target: HtpTarget, rows: R[]) => R[],
) {
  const pages: HtpCensusPage<R>[] = [];
  for (
    let target = HtpStoreCensus.next(pages, source);
    target;
    target = HtpStoreCensus.next(pages, source)
  ) {
    const t = target;
    const all = byId(
      t.kind === "listing"
        ? truth
        : truth.filter((r) => {
            const year = Number(r.year);
            return (
              /^\d{4}$/.test(r.year) &&
              year >= t.query.start &&
              year <= t.query.end &&
              (t.query.make === null || makeOf(r) === t.query.make)
            );
          }),
    );
    const rows = shown(t, all),
      last = Math.max(1, Math.ceil(rows.length / 25)),
      records = rows.slice((t.page - 1) * 25, t.page * 25);
    pages.push({
      slice: t.kind === "slice" ? t.query : null,
      page: t.page,
      next: records.length === 25,
      last: t.page < last ? last : null,
      records,
    });
  }
  return pages;
}

describe("heavytruckparts.net store census without SortBy", () => {
  test("2026-12-09 Rydemore reads its 39 items from two listing pages and two seeded year slices", () => {
    const s = supplier("rydemore"),
      source = htpStoreSource(s);
    const pages = htpReadCensus(source, live(HTP_TEXT_DECODING));
    expect(
      pages.map((p) => [p.slice, p.page, p.next, p.last, p.records.length]),
    ).toEqual([
      [null, 1, true, 2, 25],
      [null, 2, false, null, 14],
      [{ start: 1000, end: 2008, make: null }, 1, false, null, 20],
      [{ start: 2009, end: 9999, make: null }, 1, false, null, 19],
    ]);
    expect(HtpStoreCensus.census(pages, source).records).toHaveLength(39);
    const store = parseHtpStore(htpDec9("ryd-store", HTP_TEXT_DECODING), s);
    expect(HtpStoreCensus.extent(pages, store, source)).toEqual({
      items: 39,
      warning: null,
    });
  });

  test("2026-12-09 C&S lists 64 rows holding only 57 distinct items, and its year slices find the other seven", () => {
    const pages = htpReadCensus(CSTRUCK_SOURCE, live("utf-8-fatal"));
    const rows = ids(pages.filter((p) => p.slice === null)),
      slices = ids(pages.filter((p) => p.slice !== null));
    expect(rows).toHaveLength(64);
    expect(new Set(rows).size).toBe(57);
    // Page 2 repeats seven page 1 items, so seven items never appear.
    const second = ids(pages.filter((p) => p.slice === null && p.page === 2));
    expect(
      ids(pages.filter((p) => p.slice === null && p.page === 1))
        .filter((id) => second.includes(id))
        .sort(),
    ).toEqual(["8245", "8246", "8249", "8711", "9033", "9069", "9378"]);
    expect(slices).toHaveLength(64);
    expect(new Set(slices).size).toBe(64);
    expect(new Set([...rows, ...slices]).size).toBe(64);
    expect(HtpStoreCensus.census(pages, CSTRUCK_SOURCE).records).toHaveLength(
      64,
    );
    const store = parseCstruckStore(htpDec9("cs-store", "utf-8-fatal"));
    expect(HtpStoreCensus.extent(pages, store, CSTRUCK_SOURCE).warning).toBe(
      null,
    );
  });

  test("two reads that order the listing differently reconcile to the same items", () => {
    const truth = HtpStoreCensus.census(
      htpReadCensus(CSTRUCK_SOURCE, live("utf-8-fatal")),
      CSTRUCK_SOURCE,
    ).records;
    type Rows = typeof truth;
    const reads = [
      (rows: Rows) => rows,
      (rows: Rows) => [...rows].reverse(),
      // A read that repeats and skips three other items.
      (rows: Rows) => [...rows.slice(0, 61), ...rows.slice(0, 3)],
    ];
    for (const order of reads) {
      const pages = model(CSTRUCK_SOURCE, truth, (target, rows) =>
        target.kind === "listing" ? order(rows) : rows,
      );
      expect(HtpStoreCensus.census(pages, CSTRUCK_SOURCE).records).toEqual(
        truth,
      );
    }
  });

  test("2026-12-09 West Side rereads page 1 identically, yet pages 1 and 2 both hold item 149043", () => {
    const source = htpStoreSource(supplier("westside"));
    const page = (key: string, target: HtpTarget) =>
      HtpStoreCensus.parse(htpDec9(key, HTP_TEXT_DECODING), source, target);
    const first = page("ws-u1", listing(1)),
      again = page("ws-u1b", listing(1)),
      second = page("ws-u2", listing(2)),
      last = page("ws-u26", listing(26));
    expect(ids([again])).toEqual(ids([first]));
    expect(first).toMatchObject({ next: true, last: 26 });
    expect(ids([first]).filter((id) => ids([second]).includes(id))).toEqual([
      "149043",
    ]);
    expect(last).toMatchObject({ next: false, last: null });
    expect(last.records).toHaveLength(2);
    expect(
      parseHtpStore(
        htpDec9("ws-store", HTP_TEXT_DECODING),
        supplier("westside"),
      ),
    ).toBe(627);
    // The 2016 slice repeats item 147912 on pages 1 and 2: 59 rows, 58 items.
    // Its Freightliner slice is one complete page of 16.
    const year = [1, 2, 3].map((n) =>
      page(n === 1 ? "ws-y2016" : `ws-y2016-p${n}`, slice(2016, 2016, n)),
    );
    expect(year.map((p) => [p.next, p.last, p.records.length])).toEqual([
      [true, 3, 25],
      [true, 3, 25],
      [false, null, 9],
    ]);
    expect(new Set(ids(year)).size).toBe(58);
    const freightliner = page(
      "ws-y2016-freightliner",
      slice(2016, 2016, 1, "Freightliner"),
    );
    expect(freightliner).toMatchObject({ next: false, last: null });
    expect(freightliner.records).toHaveLength(16);
  });

  test("2026-12-09 placeholder years 1900, 2850 and 9999 fall inside year slices, and an empty slice shows the native no-matches control", () => {
    const westside = htpStoreSource(supplier("westside"));
    const early = HtpStoreCensus.parse(
      htpDec9("ws-r1000-1969", HTP_TEXT_DECODING),
      westside,
      slice(1000, 1969),
    );
    expect(early.records.map((r) => r.year)).toContain("1900");
    const late = HtpStoreCensus.parse(
      htpDec9("am-s2028-9999", HTP_TEXT_DECODING),
      htpStoreSource(supplier("american")),
      slice(2028, 9999),
    );
    expect(late.records.map((r) => r.year).sort()).toEqual([
      "2850",
      "9999",
      "9999",
      "9999",
      "9999",
    ]);
    const empty = htpDec9("ws-r2028-2099", HTP_TEXT_DECODING);
    expect(
      HtpStoreCensus.parse(empty, westside, slice(2028, 2099)).records,
    ).toEqual([]);
    expect(() =>
      HtpStoreCensus.parse(
        empty.replace("Sorry, no matches", "Sorry, no"),
        westside,
        slice(2028, 2099),
      ),
    ).toThrow("lacks the native no-matches control");
    // The listing itself is never empty.
    expect(() => HtpStoreCensus.parse(empty, westside, listing(1))).toThrow(
      "listing page 1",
    );
    // Nor is a truncated page ever read, whatever its query.
    expect(() =>
      HtpStoreCensus.parse(
        htpDec9("rydemore-sortby-year", HTP_TEXT_DECODING),
        htpStoreSource(supplier("rydemore")),
        listing(1),
      ),
    ).toThrow("truncated");
  });

  test("no census URL carries SortBy, and every one is a family target", () => {
    for (const s of HTP_SUPPLIERS) {
      const source = htpStoreSource(s);
      const site = htpNativeSite(s, source.cards);
      const urls: string[] = [];
      htpReadCensus(source, (url) => {
        urls.push(url);
        return site.read(url) ?? "";
      });
      expect(urls.filter((u) => /SortBy|Order=/.test(u))).toEqual([]);
      expect(urls[0]).toBe(htpListingUrl(s, 1));
    }
  });

  test("November rosters reconcile through the unsorted listing and slices for every saved store", () => {
    const counts = [...HTP_SUPPLIERS, ...HTP_REJECTED_SUPPLIERS].map((s) => {
      const source = htpStoreSource(s),
        site = htpNativeSite(s, source.cards);
      const pages = swapped(source, site.read, (_url, raw) => raw);
      return [s.code, HtpStoreCensus.census(pages, source).records.length];
    });
    expect(counts).toEqual([
      ["rydemore", 45],
      ["westside", 620],
      ["allcounty", 42],
      ["crest", 238],
      ["american", 176],
      ["vriens", 164],
      ["cohen", 27],
    ]);
  });

  test("a slice whose pages repeat one item and skip another splits by make for one year, or in two for several", () => {
    const { source, truth } = westsideTruth();
    // 2016: the listing and the 2016 slice both repeat an item in place of
    // one 2016 item, so only its make slice shows it.
    const year = byId(truth.filter((r) => r.year === "2016"));
    const missing = year
        .slice(25)
        .find((r) => year.filter((o) => makeOf(o) === makeOf(r)).length > 1),
      repeated = year[0];
    if (!missing || !repeated) throw new Error("Missing 2016 rows");
    const dense = model(source, truth, (target, rows) =>
      target.kind === "listing" ||
      (target.query.start === 2016 && target.query.make === null)
        ? swap(rows, missing, repeated)
        : rows,
    );
    expect(
      ids(
        dense.filter((p) => p.slice?.make === null && p.slice.start === 2016),
      ),
    ).not.toContain(missing.id);
    expect(HtpStoreCensus.census(dense, source).records).toEqual(byId(truth));
    expect(
      dense.filter((p) => p.slice?.start === 2016 && p.slice.make !== null)
        .length,
    ).toBe(new Set(year.map(makeOf)).size);
    // Several years: a listing that repeats ten items seeds one slice for
    // every year, and that slice's second page repeats the one item the
    // listing also skipped. Its halves show it.
    const synthetic: HtpStoreSource<HtpRow> = {
      label: "HTP test",
      supplier: "1",
      store: "1",
      cards: () => [],
    };
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: String(100 + i),
      url: `https://www.heavytruckparts.net/item/Mack/Rd688/Complete-Vehicle/1/1/${100 + i}`,
      year: String(2001 + (i % 3)),
    }));
    const [first, skipped] = [rows[0], rows[29]];
    if (!first || !skipped) throw new Error("Missing synthetic rows");
    const wide = model(synthetic, rows, (target, all) =>
      target.kind === "listing"
        ? [...all.slice(0, 20), ...all.slice(0, 10)]
        : target.query.start === 1000 && target.query.end === 9999
          ? swap(all, skipped, first)
          : all,
    );
    expect(wide.map((p) => [p.slice, p.page, p.records.length])).toEqual([
      [null, 1, 25],
      [null, 2, 5],
      [{ start: 1000, end: 9999, make: null }, 1, 25],
      [{ start: 1000, end: 9999, make: null }, 2, 5],
      // Split at the median year read, not the numeric midpoint 5499.
      [{ start: 1000, end: 2002, make: null }, 1, 20],
      [{ start: 2003, end: 9999, make: null }, 1, 10],
    ]);
    expect(HtpStoreCensus.census(wide, synthetic).records).toEqual(rows);
    // Every item read is of one year: that year becomes its own slice.
    const single = rows.map((r) => ({ ...r, year: "2005" }));
    const [one, gone] = [single[0], single[29]];
    if (!one || !gone) throw new Error("Missing synthetic rows");
    const oneYear = model(synthetic, single, (target, all) =>
      target.kind === "listing"
        ? [...all.slice(0, 20), ...all.slice(0, 10)]
        : target.query.start === 1000 && target.query.end === 9999
          ? swap(all, gone, one)
          : all,
    );
    expect(
      oneYear.slice(4).map((p) => [p.slice, p.page, p.records.length]),
    ).toEqual([
      [{ start: 1000, end: 2004, make: null }, 1, 0],
      [{ start: 2005, end: 2005, make: null }, 1, 25],
      [{ start: 2005, end: 2005, make: null }, 2, 5],
      [{ start: 2006, end: 9999, make: null }, 1, 0],
    ]);
    expect(HtpStoreCensus.census(oneYear, synthetic).records).toEqual(single);
  });

  test("a dense year's only item of its make, skipped by the listing and its year pages, is found through overlapping two-year windows", () => {
    const { source, truth } = westsideTruth();
    const year = byId(truth.filter((r) => r.year === "2016"));
    const lone = year
      .slice(25)
      .find((r) => year.filter((o) => makeOf(o) === makeOf(r)).length === 1);
    const repeated = year[0];
    if (!lone || !repeated) throw new Error("No lone 2016 make");
    const hidden = (target: HtpTarget) =>
      target.kind === "listing" ||
      (target.query.start === 2016 && target.query.end === 2016);
    const pages = model(source, truth, (target, rows) =>
      hidden(target) ? swap(rows, lone, repeated) : rows,
    );
    expect(HtpStoreCensus.census(pages, source).records).toEqual(byId(truth));
    expect(
      pages
        .filter((p) => p.slice && p.slice.start < p.slice.end && p.page === 1)
        .map((p) => p.slice)
        .filter((q) => q && q.start >= 2015 && q.end <= 2017),
    ).toEqual([
      { start: 2015, end: 2016, make: null },
      { start: 2016, end: 2017, make: null },
    ]);
    // When the windows miss it too, the census stops for the day.
    const error = thrown(() =>
      model(source, truth, (target, rows) =>
        target.kind === "listing" ||
        (target.query.start <= 2016 && target.query.end >= 2016)
          ? swap(rows, lone, repeated)
          : rows,
      ),
    );
    expect(error).not.toBeInstanceOf(HtpCensusDrift);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("HTP westside year 2016 lists 58 items"),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        "overlapping year windows and the listing show 57",
      ),
    );
  });

  test("an empty slice is drift when its only listed item sold, and structural when the listing showed several", () => {
    const synthetic: HtpStoreSource<HtpRow> = {
      label: "HTP test",
      supplier: "1",
      store: "1",
      cards: () => [],
    };
    const store = (late: number) =>
      Array.from({ length: 20 + late }, (_, i) => ({
        id: String(100 + i),
        url: `https://www.heavytruckparts.net/item/Mack/Rd688/Complete-Vehicle/1/1/${100 + i}`,
        year: i < 20 ? "2001" : "2030",
      }));
    const emptied = (rows: HtpRow[]) => () =>
      model(synthetic, rows, (target, all) =>
        target.kind === "slice" && target.query.start === 2030 ? [] : all,
      );
    const sold = thrown(() =>
      HtpStoreCensus.census(emptied(store(1))(), synthetic),
    );
    expect(sold).toBeInstanceOf(HtpCensusDrift);
    expect(sold).toHaveProperty(
      "message",
      "HTP test years 2030-9999 lists 0 items, but the census read 1 distinct items of it",
    );
    const broken = thrown(emptied(store(2)));
    expect(broken).not.toBeInstanceOf(HtpCensusDrift);
    expect(broken).toHaveProperty(
      "message",
      expect.stringContaining("lists no items at"),
    );
  });

  test("a card filed under a slice its title year falls outside fails for the day, not as drift", () => {
    const synthetic: HtpStoreSource<HtpRow> = {
      label: "HTP test",
      supplier: "1",
      store: "1",
      cards: () => [],
    };
    const rows = Array.from({ length: 21 }, (_, i) => ({
      id: String(100 + i),
      url: `https://www.heavytruckparts.net/item/Mack/Rd688/Complete-Vehicle/1/1/${100 + i}`,
      year: i < 20 ? "2001" : "2030",
    }));
    const [misfiled] = rows;
    if (!misfiled) throw new Error("Missing synthetic rows");
    // The 2001 item is filed under the later slice: the earlier slice holds
    // one item fewer than the listing showed, then the later one holds it.
    const error = thrown(() =>
      model(synthetic, rows, (target, all) =>
        target.kind === "listing"
          ? all
          : target.query.start === 1000
            ? all.filter((r) => r !== misfiled)
            : [...all, misfiled],
      ),
    );
    expect(error).not.toBeInstanceOf(HtpCensusDrift);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining('lists item 100 of year "2001"'),
    );
  });

  test("a listed row with no model year stays a row for the quality guard, unless the listing skipped it", () => {
    const synthetic: HtpStoreSource<HtpRow> = {
      label: "HTP test",
      supplier: "1",
      store: "1",
      cards: () => [],
    };
    const rows = Array.from({ length: 21 }, (_, i) => ({
      id: String(100 + i),
      url: `https://www.heavytruckparts.net/item/Mack/Rd688/Complete-Vehicle/1/1/${100 + i}`,
      year: i === 20 ? "" : "2001",
    }));
    const undated = rows[20],
      other = rows[0];
    if (!undated || !other) throw new Error("Missing synthetic rows");
    const listed = model(synthetic, rows, (_target, all) => all);
    expect(HtpStoreCensus.census(listed, synthetic).records).toEqual(rows);
    const skipped = thrown(() =>
      HtpStoreCensus.census(
        model(synthetic, rows, (target, all) =>
          target.kind === "listing" ? swap(all, undated, other) : all,
        ),
        synthetic,
      ),
    );
    expect(skipped).not.toBeInstanceOf(HtpCensusDrift);
    expect(skipped).toHaveProperty(
      "message",
      "HTP test census read 20 distinct items, but its listing holds 21 rows",
    );
  });

  test("a make slice that still misses an item after its year windows stops the census", () => {
    const { source, truth } = westsideTruth();
    const freightliners = byId(
      truth.filter((r) => r.year === "2016" && makeOf(r) === "Freightliner"),
    );
    const [repeated, missing] = [freightliners[0], freightliners.at(-1)];
    if (!missing || !repeated) throw new Error("Missing 2016 Freightliners");
    const error = thrown(() =>
      model(source, truth, (target, rows) =>
        target.kind === "listing" ||
        (target.query.start <= 2016 && target.query.end >= 2016)
          ? swap(rows, missing, repeated)
          : rows,
      ),
    );
    expect(error).not.toBeInstanceOf(HtpCensusDrift);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("overlapping year windows and the listing show"),
    );
  });

  test("counts that disagree fail closed: drift when reads differ, structure when an item is never read", () => {
    const pages = htpReadCensus(CSTRUCK_SOURCE, live("utf-8-fatal"));
    const census = (changed: typeof pages) => () =>
      HtpStoreCensus.census(changed, CSTRUCK_SOURCE);
    const listed = new Set(ids(pages.filter((p) => p.slice === null)));
    const edit = (
      index: number,
      change: (records: (typeof pages)[number]["records"]) => typeof records,
    ) =>
      pages.map((p, i) =>
        i === index ? { ...p, records: change(p.records) } : p,
      );
    const last = pages.length - 1;
    // A slice lacking an item the listing showed: the catalog moved.
    const lost = thrown(
      census(
        edit(last, (records) => {
          const gone = records.find((r) => listed.has(r.id));
          return records.filter((r) => r !== gone);
        }),
      ),
    );
    expect(lost).toBeInstanceOf(HtpCensusDrift);
    expect(lost).toHaveProperty(
      "message",
      expect.stringContaining("lists 18 items"),
    );
    // An item that changed between two reads is drift.
    const changed = thrown(
      census(
        edit(last, (records) =>
          records.map((r, j) =>
            j === 0 ? { ...r, url: r.url + "?changed" } : r,
          ),
        ),
      ),
    );
    expect(changed).toBeInstanceOf(HtpCensusDrift);
    expect(changed).toHaveProperty(
      "message",
      expect.stringContaining("changed between reads"),
    );
    // A listing row that no read showed as a distinct item: one is missing.
    const listingEnd = pages.findIndex((p) => p.slice !== null) - 1;
    const short = thrown(
      census(
        edit(listingEnd, (records) => [...records, ...records.slice(0, 1)]),
      ),
    );
    expect(short).not.toBeInstanceOf(HtpCensusDrift);
    expect(short).toHaveProperty(
      "message",
      "C&S census read 64 distinct items, but its listing holds 65 rows",
    );
    // A listed row with no model year stays a row for the quality guard.
    const undated = census(
      edit(listingEnd, (records) => {
        const [first] = records;
        if (!first) throw new Error("Missing C&S row");
        return [
          ...records,
          {
            ...first,
            id: "99999",
            url: first.url.replace(/\d+$/, "99999"),
            year: "",
          },
        ];
      }),
    )();
    expect(undated.records).toHaveLength(65);
    expect(undated.records.find((r) => r.id === "99999")?.year).toBe("");
    // Pages out of their native order lose the frontier.
    expect(
      census([...pages.slice(0, 1), ...pages.slice(2), ...pages.slice(1, 2)]),
    ).toThrow("lost its exact native page frontier");
  });

  test("a slice with no cards where the listing showed some is structural, not drift", () => {
    const empty = htpDec9("ws-r2028-2099", "utf-8-fatal");
    const read = live("utf-8-fatal");
    const error = thrown(() =>
      htpReadCensus(CSTRUCK_SOURCE, (url) =>
        url ===
        htpSliceUrl(CSTRUCK_SOURCE, { start: 1000, end: 2001, make: null }, 1)
          ? empty
          : read(url),
      ),
    );
    expect(error).not.toBeInstanceOf(HtpCensusDrift);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("C&S years 1000-2001 lists no items at"),
    );
    // A slice page that lists a year outside its query is structural too.
    expect(() =>
      htpReadCensus(CSTRUCK_SOURCE, (url) =>
        url ===
        htpSliceUrl(CSTRUCK_SOURCE, { start: 1000, end: 2001, make: null }, 1)
          ? htpDec9("cs-s2002-2006", "utf-8-fatal")
          : read(url),
      ),
    ).toThrow("outside years 1000-2001");
  });
});
