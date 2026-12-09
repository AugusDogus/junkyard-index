import { expect, spyOn, test } from "bun:test";
import {
  isDurableSourceCursorTerminal,
  serializeDurableSourceCursor,
} from "./durable-source";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import { cstruckFixture } from "./cstruck-test-fixtures";
import {
  CSTRUCK_SOURCE,
  parseCstruckPage,
  parseCstruckStore,
} from "./cstruck-parser";
import {
  CstruckCursor,
  cstruckAdvance,
  cstruckNextUrl,
  cstruckRoster,
} from "./cstruck-cursor";
import { streamCstruckInventory } from "./cstruck-connector";
import { cstruckChecksum, cstruckSnapshot } from "./cstruck-snapshot";
import {
  CSTRUCK_STORE,
  CSTRUCK_STORE_REF,
  CSTRUCK_YARD,
} from "./cstruck-yard-metadata";
import { htpListingUrl, htpSliceUrl } from "./heavytruckparts-yard-metadata";
import {
  htpReadCensus,
  htpTestSite,
  htpUnsorted,
} from "./heavytruckparts-test-site";
import { IngestionSourceFlags } from "./ingestion-source-flags";
import { VehicleDestination } from "~/lib/vehicle-destination";
import { resolveYardWebsite } from "~/lib/yard-website";

// The 2026-11-15 census: its ascending year order, read as the unsorted
// listing, and year slices built from the cards of its four year ranges.
const RANGES = ["1970-1998", "1999-2003", "2004-2006", "2007-2027"];
function site(change: (raw: string) => string = (raw) => raw) {
  return htpTestSite({
    ref: CSTRUCK_STORE_REF,
    store: cstruckFixture("store-opening"),
    listing: [1, 2, 3].map((page) =>
      change(htpUnsorted(cstruckFixture(`unfiltered-${page}`))),
    ),
    extra: RANGES.map((range) => change(cstruckFixture(`opening-${range}`))),
    cards: CSTRUCK_SOURCE.cards,
  });
}
const nov15 = site();
const serve = (url: string) => {
  const raw = nov15.read(url);
  if (raw === null) throw new Error("Unexpected C&S URL " + url);
  return raw;
};
const opening = () => htpReadCensus(CSTRUCK_SOURCE, serve);
const records = () => cstruckRoster(opening(), 64).records;
const censusPages = opening().length;
/**
 * Serves the saved census by URL. Reads after the listing's page 1 is read
 * again, and the second store read, belong to the closing census.
 */
function replay(
  change: (raw: string, url: string, closing: boolean) => string = (raw) => raw,
) {
  const requested: string[] = [];
  let emitted = 0,
    yards = 0;
  return {
    get calls() {
      return requested.length;
    },
    get emitted() {
      return emitted;
    },
    get yards() {
      return yards;
    },
    async run() {
      let cursor = CstruckCursor.initial();
      for (let index = 0; index < 2 + 2 * censusPages; index++) {
        const result = await Effect.runPromise(
          streamCstruckInventory({
            startCursor: cursor,
            previousAcceptedCount: null,
            maxPages: 1,
            readPage: (url) =>
              Effect.sync(() => {
                requested.push(url);
                const closing =
                  requested.filter(
                    (u) => u === htpListingUrl(CSTRUCK_STORE_REF, 1),
                  ).length > 1 ||
                  requested.filter((u) => u === CSTRUCK_STORE).length > 1;
                return change(serve(url), url, closing);
              }),
            onBatch: (vehicles) =>
              Effect.sync(() => {
                expect(requested).toHaveLength(2 + 2 * censusPages);
                emitted += vehicles.length;
              }),
            onYards: (values) =>
              Effect.sync(() => {
                yards += values.length;
              }),
          }),
        );
        cursor = CstruckCursor.fromWire(CstruckCursor.serialize(result.cursor));
        if (result.status === "complete") return result;
        expect(result.count).toBe(0);
        expect(result.observedVins).toEqual([]);
        expect(
          Object.values(result.accounting).every((value) => value === 0),
        ).toBe(true);
        expect(emitted).toBe(0);
      }
      throw new Error("C&S replay did not finish");
    },
  };
}

test("complete offline census reconciles 64 native items, 59 SD donors, five rejects and no duplicates", async () => {
  expect(parseCstruckStore(cstruckFixture("store-opening"))).toBe(64);
  expect(opening().map((page) => [page.slice, page.records.length])).toEqual([
    [null, 25],
    [null, 25],
    [null, 14],
    [{ start: 1000, end: 2000, make: null }, 19],
    [{ start: 2001, end: 2004, make: null }, 15],
    [{ start: 2005, end: 2011, make: null }, 18],
    [{ start: 2012, end: 9999, make: null }, 12],
  ]);
  const saved = replay(),
    result = await saved.run();
  expect(result.status).toBe("complete");
  expect(saved.calls).toBe(16);
  expect(saved.emitted).toBe(59);
  expect(saved.yards).toBe(1);
  expect(result.cursor.requests).toBe(16);
  expect(
    isDurableSourceCursorTerminal(
      "cstruck",
      serializeDurableSourceCursor(result.cursor),
    ),
  ).toBe(true);
  expect(result.count).toBe(59);
  expect(result.accounting).toEqual({
    recordsProcessed: 64,
    recordsRejected: 5,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(new Set(result.observedVins)).toEqual(
    new Set(["1HSHXAHR8SJ049429", "3C63RRGL9LG210160", "1TTE5320641074484"]),
  );
  const terminal = await Effect.runPromise(
    streamCstruckInventory({
      startCursor: result.cursor,
      previousAcceptedCount: null,
      readPage: () => Effect.die("Terminal checkpoint requested HTTP"),
      onBatch: () => Effect.die("Terminal checkpoint emitted twice"),
    }),
  );
  expect(terminal.count).toBe(0);
  expect(terminal.pagesProcessed).toBe(0);
  expect(terminal.observedVins).toEqual([]);
});

// The shared heavytruckparts.net store counter can lag the listing (West Side
// 625 vs 627 on 2026-12-04). The listing is the authority within
// max(5, 2% of the store count); the opening and closing counts still match.
test.each([63, 59])(
  "a store counter of %i that lags the 64-item listing is accepted with a warning",
  async (store) => {
    const counted = (body: string, url: string) =>
      url === CSTRUCK_STORE
        ? body.replace("Complete Vehicle - 64", `Complete Vehicle - ${store}`)
        : body;
    const input = replay(counted),
      result = await input.run();
    expect(result.status).toBe("complete");
    expect(input.emitted).toBe(59);
    expect(result.warnings).toContain(
      `C&S store page counts ${store} items, but the listing holds 64 through ${htpListingUrl(CSTRUCK_STORE_REF, 3)}; accepted within the 5-item store count tolerance`,
    );
  },
);
test("a store counter beyond the tolerance rejects the census with both counts", async () => {
  const input = replay((body, url) =>
    url === CSTRUCK_STORE
      ? body.replace("Complete Vehicle - 64", "Complete Vehicle - 58")
      : body,
  );
  await expect(input.run()).rejects.toThrow(
    `C&S store page counts 58 items, but the listing holds 64 through ${htpListingUrl(CSTRUCK_STORE_REF, 3)}; only a 5-item difference (the larger of 5 items and 2% of the store count) is tolerated`,
  );
  expect(input.emitted).toBe(0);
  expect(input.yards).toBe(0);
});

test("five actual rejects remain in the denominator, with no VIN-based descriptive repairs", () => {
  const snapshot = cstruckSnapshot(records(), null);
  expect(snapshot.rejects.map((row) => row.id).sort()).toEqual([
    "4763",
    "6130",
    "6692",
    "6899",
    "8249",
  ]);
  expect(
    snapshot.vehicles.every(
      (v) =>
        v.source === "cstruck" && v.stateAbbr === "SD" && v.imageUrl === null,
    ),
  ).toBe(true);
  expect(
    snapshot.vehicles.find((v) => v.vin === "1XP5DB9X37D663649"),
  ).toMatchObject({
    engine: "C15 CAT",
    transmission: "10 SPEED",
    stockNumber: null,
  });
  expect(snapshot.vehicles.some((v) => v.vin === "1FUPUXZB51PG05636")).toBe(
    true,
  );
  expect(cstruckChecksum("1HSHXAHR8SJ049429")).toBe(false);
  expect(cstruckChecksum("1XP5DB9X37D663649")).toBe(true);
  expect(snapshot.accounting.recordsRejected / 64).toBeLessThan(0.1);
});

test("floor, rejection, duplicate, conflicting VIN and previous-count drift guards fail closed", () => {
  const rows = records(),
    accepted = new Set(cstruckSnapshot(rows, null).vehicles.map((v) => v.vin)),
    first = rows.find((r) => accepted.has(r.vin));
  if (!first) throw new Error("Missing actual donor");
  expect(() => cstruckSnapshot(rows.slice(0, 10), null)).toThrow("minimum");
  expect(() =>
    cstruckSnapshot(
      rows.map((r, i) => (i < 3 ? { ...r, vin: "" } : r)),
      null,
    ),
  ).toThrow("rejection");
  expect(() => cstruckSnapshot(rows, 120)).toThrow("drift");
  expect(cstruckSnapshot(rows, 119).vehicles).toHaveLength(59);
  const repeated = Array.from({ length: 30 }, (_, i) => ({
    ...first,
    id: String(90000 + i),
  }));
  expect(() => cstruckSnapshot([...rows, ...repeated], null)).toThrow(
    "duplicate",
  );
  expect(() =>
    cstruckSnapshot(
      [...rows, { ...first, id: "90000", model: "CONFLICT" }],
      null,
    ),
  ).toThrow("conflict");
  expect(() =>
    cstruckSnapshot(
      [...rows, { ...first, id: "90000", make: "UNKNOWN" }],
      null,
    ),
  ).toThrow("rejected identity");
});

test.each([
  ["closing listing", "2HSFMAHR9SC048056", "2HSFMAHR9SC048057"],
  ["closing slice", "C15 CAT", "C13 CAT"],
  ["closing store", "Complete Vehicle - 64", "Complete Vehicle - 63"],
] as const)(
  "a %s mutation emits no partial vehicles",
  async (where, from, to) => {
    const input = replay((body, url, closing) =>
      closing &&
      (where === "closing store"
        ? url === CSTRUCK_STORE
        : where === "closing slice"
          ? url.includes("year_start")
          : url === htpListingUrl(CSTRUCK_STORE_REF, 1))
        ? body.replaceAll(from, to)
        : body,
    );
    await expect(input.run()).rejects.toThrow();
    expect(input.emitted).toBe(0);
    expect(input.yards).toBe(0);
  },
);

test("exact owner, native destination, price and complete-document controls are mandatory", () => {
  const raw = cstruckFixture("opening-1970-1998"),
    range = {
      kind: "slice",
      query: { start: 1970, end: 1998, make: null },
      page: 1,
    } as const;
  for (const changed of [
    raw.replaceAll("Pukwana SD", "Other SD"),
    raw.replaceAll("/7131988/1/", "/7131988/2/"),
    raw.replace("</html>", ""),
    raw.replace("Please Call", "$25,000"),
    raw.replace("CAB & CHASSIS", "RUNS AND DRIVES"),
  ])
    expect(() => parseCstruckPage(changed, range)).toThrow();
  expect(() =>
    parseCstruckStore(
      cstruckFixture("store-opening").replaceAll(
        "24988 350th Ave",
        "123 Other St",
      ),
    ),
  ).toThrow("address");
  expect(() => cstruckRoster(opening(), 58)).toThrow("store count");
});

test("checked cursor binds native traversal, requests, checksum and prior accepted count", () => {
  const start = CstruckCursor.initial(),
    next = cstruckAdvance(start, cstruckFixture("store-opening"));
  expect(cstruckNextUrl(next)).toBe(htpListingUrl(CSTRUCK_STORE_REF, 1));
  expect(() =>
    CstruckCursor.parse({ ...next, checksum: "0".repeat(64) }),
  ).toThrow("checksum");
  expect(() => CstruckCursor.parse(next, 59)).toThrow("prior-count");
  const { checksum: _checksum, ...state } = next;
  void _checksum;
  expect(() => CstruckCursor.checkpoint({ ...state, requests: 2 })).toThrow(
    "accounting",
  );
  expect(() =>
    CstruckCursor.checkpoint({ ...state, phase: "complete" }),
  ).toThrow();
  expect(() =>
    CstruckCursor.checkpoint({
      source: state.source,
      version: state.version,
      scope: state.scope,
      startedAt: state.startedAt,
      previousAcceptedCount: state.previousAcceptedCount,
      requests: 1 + 2 * censusPages - 1,
      bytes: 1 + 2 * censusPages - 1,
      total: 64,
      phase: "store-closing",
      opening: opening().slice(0, -1),
      closing: opening(),
    }),
  ).toThrow("incomplete");
});

test("C&S runs unless its flag serves false with native vehicle destinations and yard website fallback", () => {
  expect(IngestionSourceFlags.resolve({})).toContain("cstruck");
  const first = cstruckSnapshot(records(), null).vehicles[0];
  if (!first) throw new Error("Missing donor");
  expect(VehicleDestination.resolve(first)).toMatchObject({
    kind: "inventory",
    href: first.detailsUrl,
  });
  expect(resolveYardWebsite({ ...CSTRUCK_YARD, websiteUrl: null })).toEqual({
    kind: "provider",
    href: CSTRUCK_YARD.websiteUrl,
  });
});

test("saved Census exact-address interpolation grounds the SD yard", () => {
  const census = z
    .object({
      result: z.object({
        addressMatches: z.array(
          z.object({
            matchedAddress: z.string(),
            coordinates: z.object({ x: z.number(), y: z.number() }),
          }),
        ),
      }),
    })
    .parse(JSON.parse(cstruckFixture("census")));
  expect(census.result.addressMatches).toHaveLength(1);
  expect(census.result.addressMatches[0]).toEqual({
    matchedAddress: "24988 350TH AVE, PUKWANA, SD, 57370",
    coordinates: { x: CSTRUCK_YARD.lng, y: CSTRUCK_YARD.lat },
  });
  expect(cstruckFixture("owner")).toContain("auto salvage yard in Pukwana");
});

test("a native 25-card page must link Next, and foreign Next links stop", async () => {
  const { heavyTruckPartsDocument, heavyTruckPartsDivs } =
    await import("./heavytruckparts-html");
  const cards = heavyTruckPartsDivs(
    heavyTruckPartsDocument(cstruckFixture("ascending")),
    "product",
  );
  expect(cards).toHaveLength(25);
  const document = (next: string) =>
    `<html><body><div class="search_result_div">${cards.join("")}${next}</div></body></html>`;
  const query = { start: 1970, end: 2027, make: null };
  const target = { kind: "slice", query, page: 1 } as const;
  expect(() => parseCstruckPage(document(""), target)).toThrow(
    "without a Next link",
  );
  const next = htpSliceUrl(CSTRUCK_STORE_REF, query, 2).replaceAll(
    "&",
    "&amp;",
  );
  expect(
    parseCstruckPage(document(`<a href="${next}">Next</a>`), target).next,
  ).toBe(true);
  expect(() =>
    parseCstruckPage(
      document(`<a href="${next.replace("7131988", "3987345")}">Next</a>`),
      target,
    ),
  ).toThrow("pagination");
});

test("actual empty child range is complete only with the native no-matches heading", () => {
  const raw = cstruckFixture("empty-1970-1984");
  const target = {
    kind: "slice",
    query: { start: 1970, end: 1984, make: null },
    page: 1,
  } as const;
  expect(parseCstruckPage(raw, target)).toEqual({
    slice: { start: 1970, end: 1984, make: null },
    page: 1,
    next: false,
    last: null,
    records: [],
  });
  expect(() =>
    parseCstruckPage(
      raw.replace("Sorry, no matches were found for: .", "Service unavailable"),
      target,
    ),
  ).toThrow("no-matches");
});

test("slow successful requests pause with their completed work and resume without refetching", async () => {
  let now = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let calls = 0;
  const readPage = (url: string) =>
    Effect.sync(() => {
      calls++;
      now += 31_000;
      return serve(url);
    });
  try {
    const first = await Effect.runPromise(
      streamCstruckInventory({
        previousAcceptedCount: null,
        readPage,
        onBatch: () => Effect.die("Partial emission"),
      }),
    );
    expect(first.status).toBe("paused");
    expect(first.pagesProcessed).toBe(2);
    expect(first.cursor.requests).toBe(2);
    const second = await Effect.runPromise(
      streamCstruckInventory({
        startCursor: first.cursor,
        previousAcceptedCount: null,
        readPage,
        onBatch: () => Effect.die("Partial emission"),
      }),
    );
    expect(second.status).toBe("paused");
    expect(second.cursor.requests).toBe(4);
    expect(calls).toBe(4);
  } finally {
    clock.mockRestore();
  }
});

test("year slices reach placeholder years, and a listed item with no model year is a row reject", () => {
  const dated = site((raw) =>
    raw
      .replaceAll("1985 OSHKOSH", "1968 OSHKOSH")
      .replaceAll("1989 GMC", "2028 GMC"),
  );
  const read = (from: typeof dated) => (url: string) => {
    const raw = from.read(url);
    if (raw === null) throw new Error("Unexpected C&S URL " + url);
    return raw;
  };
  const roster = cstruckRoster(
    htpReadCensus(CSTRUCK_SOURCE, read(dated)),
    64,
  ).records;
  expect(roster).toHaveLength(64);
  for (const year of ["1968", "2028"])
    expect(roster.some((r) => r.year === year)).toBe(true);
  const undated = site((raw) =>
    raw.replaceAll("1993 FREIGHTLINER", "FREIGHTLINER"),
  );
  const rows = cstruckRoster(
    htpReadCensus(CSTRUCK_SOURCE, read(undated)),
    64,
  ).records;
  expect(rows.find((r) => r.id === "4786")?.year).toBe("");
  expect(cstruckSnapshot(rows, null).rejects.map((r) => r.id)).toContain(
    "4786",
  );
});

test("the census requires every listing page", () => {
  const pages = opening();
  expect(() => cstruckRoster(pages.slice(0, 2), 64)).toThrow("incomplete");
  expect(() =>
    cstruckRoster([...pages.slice(0, 1), ...pages.slice(2)], 64),
  ).toThrow("frontier");
});

test("2026-11-19 unstable native year ties repeat and skip listing items, yet the census reconciles", () => {
  const live = z
    .object({
      note: z.string(),
      receipts: z.array(z.object({ key: z.string(), status: z.literal(200) })),
      total: z.number().int().positive(),
      pages: z.record(z.string()),
    })
    .parse(
      JSON.parse(
        gunzipSync(
          readFileSync(
            new URL(
              "./cstruck-test-fixtures/unstable-year-ties.json.gz",
              import.meta.url,
            ),
          ),
        ).toString(),
      ),
    );
  const raw = (key: string) => {
    const value = live.pages[key];
    if (value === undefined) throw new Error("Missing live C&S page " + key);
    return value;
  };
  const nov19 = htpTestSite({
    ref: CSTRUCK_STORE_REF,
    store: cstruckFixture("store-opening"),
    listing: [1, 2, 3].map((page) => htpUnsorted(raw(`cstruck-page-${page}`))),
    extra: RANGES.map((range) => raw(`cstruck-${range}`)),
    cards: CSTRUCK_SOURCE.cards,
  });
  const pages = htpReadCensus(CSTRUCK_SOURCE, (url) => {
    const body = nov19.read(url);
    if (body === null) throw new Error("Unexpected C&S URL " + url);
    return body;
  });
  expect(live.total).toBe(64);
  const listed = pages
    .filter((p) => p.slice === null)
    .flatMap((p) => p.records.map((r) => r.id));
  expect(listed).toHaveLength(64);
  expect(listed.filter((id, i) => listed.indexOf(id) !== i)).toEqual([
    "6043",
    "6615",
  ]);
  expect(listed).not.toContain("6419");
  expect(listed).not.toContain("6420");
  const roster = cstruckRoster(pages, live.total).records;
  expect(new Set(roster.map((r) => r.id)).size).toBe(64);
  expect(roster.map((r) => r.id)).toEqual(
    expect.arrayContaining(["6419", "6420"]),
  );
  expect(cstruckSnapshot(roster, null).vehicles.length).toBeGreaterThan(50);
  expect(() => cstruckRoster(pages, 70)).toThrow("store count");
});
