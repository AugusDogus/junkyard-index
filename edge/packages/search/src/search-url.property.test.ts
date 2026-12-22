import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RouterSearch, SearchUrl, SearchUrlOrder } from "./search-url.ts";
import type { YardType } from "./search-yard-type.ts";

const RADII = [25, 50, 100, 250, 500] as const;
const ARRIVAL_WINDOWS = ["24h", "48h", "7d"] as const;
const SORTS = ["distance", "year-asc", "year-desc", "oldest"] as const;

const YARD_TYPE_SETS: readonly (readonly YardType[] | undefined)[] = [
  undefined,
  [],
  ["self_service"],
  ["full_service"],
  ["self_service", "full_service"],
];

const FACET_SAMPLE = gen.oneOf(
  gen.constantFrom(
    "FORD",
    "HONDA",
    "Stockton, CA",
    "Pick-n-Pull [East]",
    "U Pull-It, Omaha",
    "TX",
    "Red",
    "AWD",
    "Manual",
    "001",
    "a&b=c",
  ),
  gen.string({ minLength: 1, maxLength: 12, charset: "ascii" }).filter((s) => s.length > 0),
);

const QUERY_SAMPLE = gen.oneOf(
  gen.constantFrom(
    "Civic",
    "F-150",
    "000123",
    "true",
    "null",
    '["Ford"]',
    "-1.50",
    "# 1 + 2",
    "make:FORD AND year:>=2000",
    "yardType:full_service OR make:Saab",
  ),
  gen.string({ minLength: 1, maxLength: 16, charset: "ascii" }).filter((s) => s.length > 0),
);

const facetsGen = gen
  .array(
    gen.tuple(
      gen.constantFrom(...SearchUrl.facets),
      gen.array(FACET_SAMPLE, { minLength: 1, maxLength: 3 }),
    ),
    {
      maxLength: 4,
    },
  )
  .map((entries) => {
    const record: NonNullable<SearchUrl["facets"]> = {};

    for (const [key, values] of entries) {
      record[key] = values;
    }

    return Object.keys(record).length > 0 ? record : undefined;
  });

const searchUrlGen = gen
  .record({
    query: gen.option(QUERY_SAMPLE),
    expression: gen.bool(),
    arrivalWindow: gen.option(gen.constantFrom(...ARRIVAL_WINDOWS)),
    radius: gen.option(gen.constantFrom(...RADII)),
    hasArea: gen.bool(),
    lat: gen.int({ min: -9000, max: 9000 }).map((v) => v / 100),
    lng: gen.int({ min: -18000, max: 18000 }).map((v) => v / 100),
    facets: facetsGen,
    minYear: gen.option(gen.int({ min: 1950, max: 2027 })),
    maxYear: gen.option(gen.int({ min: 1950, max: 2027 })),
    yardTypes: gen.constantFrom(...YARD_TYPE_SETS),
    sort: gen.option(gen.constantFrom(...SORTS)),
  })
  .map((raw): SearchUrl => {
    const out: SearchUrl = {};

    if (raw.query !== null) {
      out.query = raw.query;

      if (raw.expression) out.expression = true;
    }

    if (raw.arrivalWindow !== null) out.arrivalWindow = raw.arrivalWindow;

    if (raw.radius !== null) {
      out.radius = raw.radius;

      if (raw.hasArea) out.area = { lat: raw.lat, lng: raw.lng };
    }

    if (raw.facets !== undefined) out.facets = raw.facets;

    if (raw.minYear !== null) out.minYear = raw.minYear;

    if (raw.maxYear !== null) out.maxYear = raw.maxYear;

    if (raw.yardTypes !== undefined) out.yardTypes = raw.yardTypes;

    if (raw.sort !== null) out.sort = raw.sort;

    return out;
  });

propTest(
  "SearchUrl.format and SearchUrl.parse round-trip canonically and stabilize after one pass",
  property(searchUrlGen, (url, cx) => {
    cx.collect(url.facets ? "with-facets" : "no-facets");
    cx.collect(url.area ? "with-area" : "no-area");
    cx.collect(url.expression ? "expression" : "plain");

    const formatted = SearchUrl.format("/search", url);
    expect(formatted.startsWith("/search")).toBe(true);
    const searchPart = formatted.slice("/search".length);
    const params = new URLSearchParams(searchPart);
    const parsed = SearchUrl.parse(params);

    // Format -> parse -> format must be strictly idempotent.
    const reformatted = SearchUrl.format("/search", parsed);
    expect(reformatted).toBe(formatted);

    // Core fields round-trip faithfully.
    expect(parsed.query).toBe(url.query);
    expect(parsed.expression).toBe(url.query && url.expression ? true : undefined);
    expect(parsed.arrivalWindow).toBe(url.arrivalWindow);
    expect(parsed.radius).toBe(url.radius);
    expect(parsed.area).toEqual(url.area);
    expect(parsed.minYear).toBe(url.minYear);
    expect(parsed.maxYear).toBe(url.maxYear);
    expect(parsed.sort).toBe(url.sort);
    expect(parsed.facets).toEqual(url.facets);

    // RouterSearch preserves every param verbatim on the formatted query string.
    if (searchPart) {
      expect(RouterSearch.stringify(RouterSearch.parse(searchPart))).toBe(searchPart);
    }
  }),
);

propTest(
  "SearchUrl.update preserves locked facets and unrelated params in canonical key order without mutating input",
  property(
    searchUrlGen,
    searchUrlGen,
    gen.uniqueArray(gen.constantFrom(...SearchUrl.facets), { maxLength: 4 }),
    gen.array(
      gen.tuple(
        gen.constantFrom("utm_source", "saveSearch", "page", "ref"),
        gen.constantFrom("1", "partner", "email", "2"),
      ),
      { maxLength: 3 },
    ),
    (beforeUrl, nextUrl, locked, extras) => {
      const beforeFormatted = SearchUrl.format("/search", beforeUrl);
      const original = new URLSearchParams(beforeFormatted.slice("/search".length));

      for (const [k, v] of extras) {
        original.append(k, v);
      }

      const snapshotBefore = original.toString();
      const updated = SearchUrl.update(original, nextUrl, locked);

      // Original URLSearchParams must never be mutated.
      expect(original.toString()).toBe(snapshotBefore);

      // Unrelated params are preserved in order.
      const extraKeys = new Set(extras.map(([k]) => k));

      for (const key of extraKeys) {
        expect(updated.getAll(key)).toEqual(original.getAll(key));
      }

      // Locked facets retain their exact raw values from `original`.
      for (const facet of locked) {
        expect(updated.getAll(`${facet}[]`)).toEqual(original.getAll(`${facet}[]`));
        expect(updated.getAll(facet)).toEqual(original.getAll(facet));
      }

      // Unlocked facets match `nextUrl`.
      const parsedUpdated = SearchUrl.parse(updated);

      for (const facet of SearchUrl.facets) {
        if (locked.includes(facet)) continue;
        expect(parsedUpdated.facets?.[facet]).toEqual(nextUrl.facets?.[facet]);
      }

      // Known keys must appear in SearchUrlOrder.keys order before any unknown keys.
      const knownIndex = new Map<string, number>(
        SearchUrlOrder.keys.map((key, index) => [key, index]),
      );

      let lastKnown = -1;
      let sawUnknown = false;

      for (const [key] of updated) {
        const idx = knownIndex.get(key);

        if (idx === undefined) {
          sawUnknown = true;
        } else {
          expect(sawUnknown).toBe(false);
          expect(idx).toBeGreaterThanOrEqual(lastKnown);
          lastKnown = idx;
        }
      }
    },
  ),
);

propTest(
  "SearchUrl.parse never throws on arbitrary query parameters and validates output domains",
  property(
    gen.array(
      gen.tuple(
        gen.oneOf(
          gen.constantFrom(...SearchUrlOrder.keys),
          gen.string({ minLength: 1, maxLength: 10, charset: "ascii" }),
        ),
        gen.string({ maxLength: 20, charset: "ascii" }),
      ),
      { maxLength: 12 },
    ),
    (entries) => {
      const params = new URLSearchParams();

      for (const [key, value] of entries) {
        params.append(key, value);
      }

      const parsed = SearchUrl.parse(params);

      if (parsed.area !== undefined) {
        expect(parsed.area.lat).toBeGreaterThanOrEqual(-90);
        expect(parsed.area.lat).toBeLessThanOrEqual(90);
        expect(parsed.area.lng).toBeGreaterThanOrEqual(-180);
        expect(parsed.area.lng).toBeLessThanOrEqual(180);
        expect(parsed.radius).toBeDefined();
      }

      if (parsed.radius !== undefined) {
        expect(RADII).toContain(parsed.radius);
      }

      if (parsed.arrivalWindow !== undefined) {
        expect(ARRIVAL_WINDOWS).toContain(parsed.arrivalWindow);
      }

      if (parsed.yardTypes !== undefined) {
        for (const yt of parsed.yardTypes) {
          expect(["self_service", "full_service"]).toContain(yt);
        }
      }
    },
  ),
);
