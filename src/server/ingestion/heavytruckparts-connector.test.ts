import { describe, expect, test } from "bun:test";
import { isDurableSourceCursorTerminal } from "./durable-source";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Cause, Effect } from "effect";
import { z } from "zod";
import { validationRejectionKind } from "./ingestion-validation";
import {
  HTP_SUPPLIERS,
  htpListingUrl,
  htpSliceUrl,
  htpStoreUrl,
} from "./heavytruckparts-yard-metadata";
import {
  HTP_NO_VIN_SUPPLIER,
  HTP_REJECTED_SUPPLIERS,
  HTP_RETAIL_SUPPLIER,
} from "./heavytruckparts-qualification-fixtures";
import {
  htpStoreSource,
  parseHtpPage,
  parseHtpStore,
} from "./heavytruckparts-catalog";
import {
  HtpCensusDrift,
  htpExtent,
  htpPageSchema,
  htpRoster,
  type HtpPage,
} from "./heavytruckparts-census";
import {
  HeavytruckpartsCursor,
  type HtpCursor,
} from "./heavytruckparts-cursor";
import {
  fetchHtpPage,
  htpAdvance,
  HeavytruckpartsProviderError,
  streamHeavytruckpartsInventory,
} from "./heavytruckparts-connector";
import {
  htpExclusion,
  htpSnapshot,
  htpSupplierSnapshot,
  type HtpVehicle,
} from "./heavytruckparts-snapshot";
import { HtpStoreCensus } from "./heavytruckparts-store-census";
import {
  htpNative as read,
  htpNativeBytes as fixtureBytes,
  htpNativeSite,
  htpReadCensus,
  htpUnsorted,
} from "./heavytruckparts-test-site";
import { IngestionSourceFlags } from "./ingestion-source-flags";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { decodeResponseText } from "./ipullupull-response-text";
import type { HtpSupplier } from "./heavytruckparts-yard-metadata";
import {
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-cursor";

// November 2026 responses of every saved store, read as the unsorted
// listing (each store's DESC order) plus year slices built from the cards of
// both orders; see `htpNativeSite`.
const sites = new Map<string, ReturnType<typeof htpNativeSite>>();
function site(s: HtpSupplier) {
  const cached = sites.get(s.code);
  if (cached) return cached;
  const built = htpNativeSite(s, htpStoreSource(s).cards);
  sites.set(s.code, built);
  return built;
}
function census(s: HtpSupplier) {
  const total = parseHtpStore(read(s.code + "-store"), s);
  const pages = htpReadCensus(htpStoreSource(s), (url) => {
    const raw = site(s).read(url);
    if (raw === null) throw new Error("Unexpected offline URL " + url);
    return raw;
  });
  expect(parseHtpStore(read(s.code + "-store-closing"), s)).toBe(total);
  return { code: s.code, total, pages, opening: pages, closing: pages };
}
function response(url: string) {
  for (const s of HTP_SUPPLIERS) {
    const raw = site(s).read(url);
    if (raw !== null) return raw;
  }
  throw new Error("Unexpected offline URL " + url);
}
const first = HTP_SUPPLIERS[0];
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("HeavyTruckParts marketplace", () => {
  test("saved original bytes and serial four-second request receipts remain auditable", () => {
    const receipts = z
      .array(
        z.object({
          key: z.string(),
          url: z.string(),
          status: z.number(),
          started: z.number(),
          finished: z.number(),
          bytes: z.number(),
        }),
      )
      .parse(
        JSON.parse(
          readFileSync(
            new URL(
              "./heavytruckparts-test-fixtures/receipts.json",
              import.meta.url,
            ),
            "utf8",
          ),
        ),
      );
    expect(receipts).toHaveLength(174);
    expect(
      receipts.filter(
        (r) => new URL(r.url).hostname === "www.heavytruckparts.net",
      ),
    ).toHaveLength(157);
    for (const [index, r] of receipts.entries()) {
      expect(fixtureBytes(r.key).byteLength).toBe(r.bytes);
      expect(r.finished).toBeGreaterThanOrEqual(r.started);
      const prior = receipts[index - 1];
      if (prior) expect(r.started - prior.finished).toBeGreaterThanOrEqual(4);
    }
  });
  test("every yard coordinate comes from its saved exact-address geocoder match", () => {
    for (const s of HTP_SUPPLIERS) {
      if (s.code === "crest" || s.code === "american") {
        const matches = z
          .array(
            z.object({
              lat: z.string(),
              lon: z.string(),
              address: z.object({
                house_number: z.string(),
                postcode: z.string(),
                "ISO3166-2-lvl4": z.string(),
              }),
            }),
          )
          .parse(JSON.parse(read(s.code + "-nominatim-address")));
        expect(matches).toHaveLength(1);
        const m = matches[0];
        if (!m) throw new Error("No OSM address match");
        const houseNumber = s.yard.address?.split(" ")[0];
        if (!houseNumber) throw new Error("Yard lacks a house number");
        expect(m.address.house_number).toBe(houseNumber);
        expect(m.address.postcode).toBe(s.yard.postalCode);
        expect(m.address["ISO3166-2-lvl4"]).toBe("US-" + s.yard.state);
        expect([Number(m.lat), Number(m.lon)]).toEqual([
          s.yard.lat,
          s.yard.lng,
        ]);
      } else {
        const result = z
          .object({
            result: z.object({
              addressMatches: z.array(
                z.object({
                  coordinates: z.object({ x: z.number(), y: z.number() }),
                  addressComponents: z.object({
                    state: z.string(),
                    zip: z.string(),
                  }),
                }),
              ),
            }),
          })
          .parse(JSON.parse(read(s.code + "-census")));
        expect(result.result.addressMatches).toHaveLength(1);
        const m = result.result.addressMatches[0];
        if (!m) throw new Error("No Census address match");
        expect(m.addressComponents.state).toBe(s.yard.state);
        expect(m.addressComponents.zip).toBe(s.yard.postalCode);
        expect([m.coordinates.y, m.coordinates.x]).toEqual([
          s.yard.lat,
          s.yard.lng,
        ]);
      }
    }
  });
  test("complete saved native rosters reconcile to each independent store count", () => {
    const censuses = HTP_SUPPLIERS.map(census);
    const snapshot = htpSnapshot(censuses, null);
    expect(new Set(snapshot.vehicles.map((v) => v.stateAbbr)).size).toBe(5);
    expect(
      snapshot.vehicles.every(
        (v) =>
          v.source === "heavytruckparts" &&
          v.detailsUrl?.startsWith("https://www.heavytruckparts.net/item/") &&
          v.lat !== 0 &&
          v.lng !== 0,
      ),
    ).toBe(true);
    expect(snapshot.vehicles).toHaveLength(834);
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 1121,
      recordsRejected: 20,
      recordsExcluded: 256,
      duplicateVehicles: 11,
    });
    expect(snapshot.accounting.recordsExcluded).toBeGreaterThan(200);
    expect(snapshot.accounting.duplicateVehicles).toBe(11);
  });
  test("retail stock stays out, while explicit non-running and salvage units qualify", () => {
    const results = HTP_SUPPLIERS.map((s) => {
      const c = census(s);
      return {
        s,
        snapshot: htpSupplierSnapshot(s, htpRoster(s, c.pages)),
      };
    });
    expect(
      results.find((r) => r.s.code === "rydemore")?.snapshot.vehicles,
    ).toHaveLength(8);
    expect(HTP_SUPPLIERS.map((s) => s.supplier)).not.toContain(
      HTP_RETAIL_SUPPLIER.supplier,
    );
    expect(
      results.find((r) => r.s.code === "american")?.snapshot.vehicles,
    ).toHaveLength(3);
  });
  test("CA Truck Parts stays out after its native VIN field disappeared", () => {
    const ca = HTP_NO_VIN_SUPPLIER;
    expect(HTP_SUPPLIERS.map((s) => s.supplier)).not.toContain(ca.supplier);
    // November 15: every card carried a native VIN attribute and qualified.
    const c = census(ca);
    const before = htpRoster(ca, c.pages);
    expect(before.map((r) => r.vin.length)).toEqual([17, 17, 17, 17]);
    expect(htpSupplierSnapshot(ca, before).vehicles).toHaveLength(4);
    // November 23: the same four items, with no VIN attribute on any card.
    const after = parseHtpPage(
      htpUnsorted(
        decodeResponseText(
          gunzipSync(
            readFileSync(
              new URL(
                "./heavytruckparts-test-fixtures/catruck-desc-1-2026-11-23.html.gz",
                import.meta.url,
              ),
            ),
          ),
          HTP_TEXT_DECODING,
        ),
      ),
      ca,
      { kind: "listing", page: 1 },
    ).records;
    expect(after.map((r) => r.id).sort()).toEqual(
      before.map((r) => r.id).sort(),
    );
    expect(after.every((r) => r.vin === "")).toBe(true);
    expect(() => htpSupplierSnapshot(ca, after)).toThrow(
      "HTP catruck supplier quality failed: 0 accepted, 4 rejected, 0 excluded, 0 duplicates",
    );
  });
  test("saved Please Call dealer stock and Crest running firetruck stay out", () => {
    const bw = HTP_RETAIL_SUPPLIER;
    const c = census(bw);
    const rows = htpRoster(bw, c.pages);
    const sprinter = rows.find((r) => r.id === "9577");
    if (!sprinter) throw new Error("Saved B&W Sprinter missing");
    expect(sprinter.price).toBe("Please Call");
    expect(sprinter.description).toContain("40,745 Miles");
    expect(htpExclusion(sprinter, bw)).toBe("retail-resale");
    const donor = rows.find((r) => /needs injection pump/i.test(r.description));
    if (!donor) throw new Error("Saved non-running B&W truck missing");
    expect(htpExclusion(donor, bw)).toBeNull();
    const mileageStock = rows.filter(
      (r) => r.price === "Please Call" && /[\d,]+\s+miles/i.test(r.description),
    );
    expect(mileageStock.length).toBeGreaterThan(0);
    expect(
      mileageStock.every((r) => htpExclusion(r, bw) === "retail-resale"),
    ).toBe(true);
    const crest = HTP_SUPPLIERS.find((s) => s.code === "crest");
    if (!crest) throw new Error("Crest fixture missing");
    const cc = census(crest);
    const crestRows = htpRoster(crest, cc.pages);
    const firetruck = crestRows.find((r) =>
      /TEST DRVN RUNS GREAT/i.test(r.description),
    );
    if (!firetruck) throw new Error("Saved retail Crest firetruck missing");
    expect(htpExclusion(firetruck, crest)).toBe("retail-resale");
    // A second listing for this VIN explicitly describes a dismantled donor.
    const dismantled = crestRows.find((r) => r.id === "11549");
    if (!dismantled) throw new Error("Saved dismantled Crest donor missing");
    expect(dismantled.vin).toBe(firetruck.vin);
    expect(htpExclusion(dismantled, crest)).toBeNull();
    const snapshot = htpSupplierSnapshot(crest, crestRows);
    expect(
      snapshot.vehicles.find((v) => v.vin === firetruck.vin)?.detailsUrl,
    ).toBe(dismantled.url);
  });
  test("native HTP make truncations resolve to canonical display makes", () => {
    const aliases = [
      ["WESTERN STAR TR", "Western Star"],
      ["WHITEGMC", "White GMC"],
      ["UD TRUCK", "UD"],
    ] as const;
    for (const [native, canonical] of aliases) {
      const supplier = HTP_SUPPLIERS.find(
        (s) => s.code === (native === "UD TRUCK" ? "crest" : "westside"),
      );
      if (!supplier) throw new Error("Saved supplier missing");
      const c = census(supplier);
      const row = htpRoster(supplier, c.pages).find((r) => r.make === native);
      if (!row) throw new Error("Saved make missing: " + native);
      const snapshot = htpSupplierSnapshot({ ...supplier, minimum: 1 }, [row]);
      expect(snapshot.vehicles[0]?.make).toBe(canonical);
    }
  });
  test.each([...HTP_REJECTED_SUPPLIERS])(
    "$code fails its own 10% guard",
    (s) => {
      const c = census(s);
      expect(() => htpSupplierSnapshot(s, htpRoster(s, c.pages))).toThrow(
        "supplier quality failed",
      );
    },
  );
  test("intentional scope exclusions never hide identity rejects or discard CAT road trucks", () => {
    const s = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!s) throw new Error("West Side fixture missing");
    const c = census(s),
      rows = htpRoster(s, c.pages);
    const truck = rows.find((r) => r.make === "CAT" && r.model === "CT660");
    if (!truck) throw new Error("CAT road truck fixture missing");
    expect(htpExclusion(truck, s)).toBeNull();
    for (const row of rows.filter((r) =>
      /^(?:Attachment|BOAT|Epic|ROADTEC|Sullair|Talbert|Universal)$/.test(
        r.make,
      ),
    ))
      expect(htpExclusion(row, s)).toBe("equipment-trailer-or-golf-cart");
    const accepted = htpSupplierSnapshot(s, rows).vehicles[0];
    const base = rows.find((r) => r.url === accepted?.detailsUrl);
    if (!base) throw new Error("Accepted road vehicle missing");
    const small = { ...s, minimum: 1 };
    expect(() =>
      htpSupplierSnapshot(small, [
        base,
        { ...base, id: "999999", vin: "INVALID" },
      ]),
    ).toThrow("supplier quality");
    expect(() =>
      htpSupplierSnapshot(
        small,
        Array.from({ length: 5 }, (_, i) => ({
          ...base,
          id: String(900000 + i),
        })),
      ),
    ).toThrow("supplier quality");
    expect(() =>
      htpSupplierSnapshot(small, [
        base,
        { ...base, id: "999999", model: "CONFLICT" },
      ]),
    ).toThrow("conflict");
    expect(() =>
      htpSupplierSnapshot(small, [
        base,
        { ...base, id: "999999", model: "UNKNOWN" },
      ]),
    ).toThrow("overlaps");
  });
  test("the census rejects missing pages, changing native claims and store counts past the tolerance", () => {
    const c = census(first),
      row = c.pages[0]?.records[0];
    if (!row) throw new Error("fixture row missing");
    expect(() => htpRoster(first, c.pages.slice(1))).toThrow(
      "lost its exact native page frontier",
    );
    const changed = c.pages.map((p) =>
      p.slice !== null
        ? {
            ...p,
            records: p.records.map((r) =>
              r.id === row.id ? { ...r, model: r.model + " CHANGED" } : r,
            ),
          }
        : p,
    );
    expect(() => htpRoster(first, changed)).toThrow("changed between");
    // The store count cross-checks the listing within the larger of 5 items
    // and 2% of the counter.
    expect(htpExtent(first, c.pages, c.total + 5).items).toBe(c.total);
    expect(() => htpExtent(first, c.pages, c.total + 6)).toThrow(
      "only a 5-item difference (the larger of 5 items and 2% of the store count) is tolerated",
    );
  });
  test("owner, item category, store, pagination and truncation drift stop collection", () => {
    const raw = response(htpListingUrl(first, 1));
    for (const bad of [
      raw.replaceAll("/4594927/1/", "/4594927/2/"),
      raw.replaceAll(
        "/Complete-Vehicle/4594927/",
        "/Whole-Truck-For-Resale/4594927/",
      ),
      raw.replaceAll(
        "Location:</strong> FITCHBURG MA",
        "Location:</strong> BOSTON MA",
      ),
      raw.replaceAll("page=2", "page=3"),
      raw.slice(0, raw.lastIndexOf("</body>")),
    ])
      expect(() =>
        parseHtpPage(bad, first, { kind: "listing", page: 1 }),
      ).toThrow();
    expect(() =>
      parseHtpStore(
        read(first.code + "-store").replaceAll(
          "88 BENSON STREET",
          "89 BENSON STREET",
        ),
        first,
      ),
    ).toThrow("identity");
  });
  test("cursor binds supplier order, page frontier, accounting and corruption checksum", () => {
    const initial = HeavytruckpartsCursor.initial();
    const next = htpAdvance(initial, read(first.code + "-store"));
    expect(
      parseDurableSourceCursor(
        "heavytruckparts",
        serializeDurableSourceCursor(next),
      ),
    ).toEqual(next);
    expect(() =>
      HeavytruckpartsCursor.parse({ ...next, requests: 99 }),
    ).toThrow();
    expect(() =>
      HeavytruckpartsCursor.parse({ ...next, checksum: "00000000" }),
    ).toThrow();
    const { checksum: _checksum, ...state } = initial;
    void _checksum;
    expect(() =>
      HeavytruckpartsCursor.checkpoint({ ...state, phase: "ready" }),
    ).toThrow("terminal");
    expect(() =>
      HeavytruckpartsCursor.checkpoint({
        ...next,
        pages: [{ slice: null, page: 2, next: false, last: null, records: [] }],
      }),
    ).toThrow();
  });
  test("chunked offline replay withholds all output until the source closes, then terminal resume fetches nothing", async () => {
    let cursor: HtpCursor = HeavytruckpartsCursor.initial(),
      requests = 0;
    const vehicles: HtpVehicle[] = [],
      yards: string[] = [];
    while (cursor.phase !== "complete") {
      const result = await Effect.runPromise(
        streamHeavytruckpartsInventory({
          startCursor: cursor,
          maxPages: 8,
          readPage: (url) => {
            requests++;
            return Effect.succeed(response(url));
          },
          onBatch: (rows) =>
            Effect.sync(() => {
              vehicles.push(...rows);
            }),
          onYards: (rows) =>
            Effect.sync(() => {
              yards.push(...rows.map((y) => y.code));
            }),
        }),
      );
      cursor = result.cursor;
      if (result.status === "paused") {
        expect(result.count).toBe(0);
        expect(vehicles).toHaveLength(0);
        expect(yards).toHaveLength(0);
      }
    }
    expect(requests).toBe(cursor.requests);
    expect(vehicles.length).toBeGreaterThan(700);
    expect(yards).toHaveLength(HTP_SUPPLIERS.length);
    expect(
      isDurableSourceCursorTerminal(
        "heavytruckparts",
        serializeDurableSourceCursor(cursor),
      ),
    ).toBe(true);
    const terminal = await Effect.runPromise(
      streamHeavytruckpartsInventory({
        startCursor: cursor,
        readPage: () => Effect.die("terminal fetched"),
        onBatch: () => Effect.die("terminal emitted"),
      }),
    );
    expect(terminal.count).toBe(0);
    expect(terminal.pagesProcessed).toBe(0);
  }, 60_000);
  test("a closing census whose roster differs, as when one item sold and another was listed, is drift", async () => {
    const sold = census(first).pages[0]?.records[0];
    if (!sold) throw new Error("fixture row missing");
    let listings = 0;
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        let cursor: HtpCursor = HeavytruckpartsCursor.initial();
        for (let chunk = 0; chunk < 80 && cursor.phase !== "complete"; chunk++)
          cursor = (yield* streamHeavytruckpartsInventory({
            startCursor: cursor,
            readPage: (url) =>
              Effect.sync(() => {
                if (url === htpListingUrl(first, 1)) listings++;
                const raw = response(url);
                // From the second read of Rydemore's listing on, one item has
                // been replaced by a new one of the same year and make.
                return listings > 1 && url.includes("fltpc=4594927")
                  ? raw.replaceAll(sold.id, "9" + sold.id)
                  : raw;
              }),
            onBatch: () => Effect.die("emitted"),
          })).cursor;
      }),
    );
    expect(listings).toBe(2);
    if (exit._tag !== "Failure") throw new Error("census did not fail");
    const error = Cause.failureOption(exit.cause);
    if (error._tag !== "Some") throw new Error("census died");
    expect(validationRejectionKind(error.value)).toBe("transient");
    expect(error.value.message).toContain(
      `HTP ${first.code} closing census holds different items than the opening census`,
    );
  });
  test("closing count changes and previous-count drift emit no partial source", async () => {
    const initial = HeavytruckpartsCursor.initial();
    let cursor = htpAdvance(initial, read(first.code + "-store"));
    while (cursor.phase === "census" || cursor.phase === "closing")
      cursor = htpAdvance(
        cursor,
        response(HeavytruckpartsCursor.nextUrl(cursor)),
      );
    expect(() =>
      htpAdvance(
        cursor,
        read(first.code + "-store").replace(
          "Complete Vehicle - 45",
          "Complete Vehicle - 46",
        ),
      ),
    ).toThrow("closing store count");
    const censuses = HTP_SUPPLIERS.map(census);
    expect(() => htpSnapshot(censuses, 10000)).toThrow("drift");
    const bad = await Effect.runPromiseExit(
      streamHeavytruckpartsInventory({
        startCursor: cursor,
        readPage: () =>
          Effect.fail(new HeavytruckpartsProviderError("test", "blocked")),
        onBatch: () => Effect.die("emitted"),
      }),
    );
    expect(bad._tag).toBe("Failure");
  });
  test("2026-11-18 catalog turnover while the census reads is a transient rejection, so the day retries", async () => {
    const store = read(first.code + "-store");
    const failure = async (
      startCursor: HtpCursor,
      page: (url: string) => string,
    ) => {
      // Rydemore's two censuses and store reads span two chunks.
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          let cursor = startCursor;
          for (let chunk = 0; chunk < 3; chunk++)
            cursor = (yield* streamHeavytruckpartsInventory({
              startCursor: cursor,
              readPage: (url) => Effect.succeed(page(url)),
              onBatch: () => Effect.die("emitted"),
            })).cursor;
        }),
      );
      if (exit._tag !== "Failure") throw new Error("census did not fail");
      const error = Cause.failureOption(exit.cause);
      if (error._tag !== "Some") throw new Error("census died");
      return {
        message: error.value.message,
        kind: validationRejectionKind(error.value),
      };
    };
    const storeCount = (count: number) => (url: string) =>
      url === htpStoreUrl(first)
        ? store.replace("Complete Vehicle - 45", `Complete Vehicle - ${count}`)
        : response(url);
    // Since 2026-12-03 the listing's own pagination sets its extent and the
    // store count only cross-checks it: a gap within the larger of 5 items
    // and 2% of the counter is accepted with a warning, while a larger gap
    // rejects with both counts for the day once the closing store read shows
    // the counter held. A counter that moved in between is turnover, so the
    // day retries.
    const listed = census(first);
    expect(htpExtent(first, listed.pages, 50)).toEqual({
      items: 45,
      warning: `HTP ${first.code} store page counts 50 items, but the listing holds 45 through ${htpListingUrl(first, 2)}; accepted within the 5-item store count tolerance`,
    });
    const gap = await failure(HeavytruckpartsCursor.initial(), storeCount(51));
    expect(gap.message).toContain(
      `HTP ${first.code} store page counts 51 items, but the listing holds 45 through ${htpListingUrl(first, 2)}; only a 5-item difference (the larger of 5 items and 2% of the store count) is tolerated`,
    );
    expect(gap.message).toContain("Inspect saved evidence");
    expect(gap.kind).toBe("deterministic");
    let storeReads = 0;
    const moved = await failure(HeavytruckpartsCursor.initial(), (url) =>
      storeCount(url === htpStoreUrl(first) && storeReads++ > 0 ? 50 : 51)(url),
    );
    expect(moved.message).toContain("closing store count changed");
    expect(moved.kind).toBe("transient");
    // Evidence that does not fit turnover stays deterministic: a pagination
    // link in a new format, or a page whose cards no longer parse.
    for (const [page, message] of [
      [
        (url: string) =>
          storeCount(51)(url).replaceAll("&amp;page=2'", "&amp;p=2'"),
        "pagination disagrees",
      ],
      [
        (url: string) =>
          response(url).replaceAll(
            'class="product border rounded"',
            'class="card border rounded"',
          ),
        "lists 0 items and links Next",
      ],
    ] as const) {
      const broken = await failure(HeavytruckpartsCursor.initial(), page);
      expect(broken.message).toContain(message);
      expect(broken.message).toContain("Inspect saved evidence");
      expect(broken.kind).toBe("deterministic");
    }
    // A later listing page that turnover emptied ends the listing early, so
    // the slices read more items than its rows: drift.
    const emptied = await failure(HeavytruckpartsCursor.initial(), (url) =>
      url === htpListingUrl(first, 2)
        ? response(url).replaceAll(
            'class="product border rounded"',
            'class="card border rounded"',
          )
        : response(url),
    );
    expect(emptied.message).toContain(
      `HTP ${first.code} census read 45 distinct items, but its listing holds 25 rows`,
    );
    expect(emptied.kind).toBe("transient");
    // An empty slice page is accepted only with the native no-matches
    // control; cards that no longer parse are not an empty year.
    const lastPage = response(htpListingUrl(first, 2));
    const emptySlice = thrown(() =>
      parseHtpPage(
        lastPage.replaceAll(
          'class="product border rounded"',
          'class="card border rounded"',
        ),
        first,
        {
          kind: "slice",
          query: { start: 2005, end: 2005, make: "Kenworth" },
          page: 1,
        },
      ),
    );
    expect(emptySlice).not.toBeInstanceOf(HtpCensusDrift);
    expect(emptySlice).toHaveProperty(
      "message",
      `HTP ${first.code} slice page ${htpSliceUrl(first, { start: 2005, end: 2005, make: "Kenworth" }, 1)} lists no items and lacks the native no-matches control`,
    );
    let closing = htpAdvance(HeavytruckpartsCursor.initial(), store);
    while (closing.phase === "census" || closing.phase === "closing")
      closing = htpAdvance(
        closing,
        response(HeavytruckpartsCursor.nextUrl(closing)),
      );
    const closed = await failure(closing, storeCount(46));
    expect(closed.message).toContain("closing store count changed");
    expect(closed.kind).toBe("transient");
    // An item that differs between reads, or a slice holding an item the
    // listing never counted, is catalog drift.
    const c = census(first),
      at = c.pages.findIndex((p) => p.slice !== null),
      row = c.pages[at]?.records[0];
    if (!row) throw new Error("fixture row missing");
    type Row = HtpPage["records"][number];
    const sliced = (change: (records: Row[]) => Row[]) =>
      c.pages.map((p, i) =>
        i === at ? { ...p, records: change(p.records) } : p,
      );
    for (const pages of [
      sliced((records) => [...records, { ...row, id: "999999999" }]),
      sliced((records) =>
        records.map((r) =>
          r.id === row.id ? { ...r, model: r.model + " CHANGED" } : r,
        ),
      ),
    ])
      expect(() => htpRoster(first, pages)).toThrow(HtpCensusDrift);
    // Ownership and structure changes stay deterministic for the day.
    const foreign = await failure(HeavytruckpartsCursor.initial(), (url) =>
      url === htpListingUrl(first, 1)
        ? response(url).replaceAll("/4594927/1/", "/4594927/2/")
        : response(url),
    );
    expect(foreign.message).toContain("Inspect saved evidence");
    expect(foreign.kind).toBe("deterministic");
  });
  test("new source runs unless its flag serves false and HTTP destinations are supplier-bound", async () => {
    expect(IngestionSourceFlags.resolve({})).toContain("heavytruckparts");
    for (const url of [
      "https://example.com/",
      htpStoreUrl(HTP_RETAIL_SUPPLIER),
      htpListingUrl(HTP_RETAIL_SUPPLIER, 1),
      htpStoreUrl(first) + "&page=1",
      htpListingUrl(first, 1) + "&SortBy=year",
      `${htpListingUrl(first, 1)}&SortBy=year&Order=asc&page=2`,
      htpListingUrl(first, 2) + "&page=3",
      htpListingUrl(first, 1).replace("4594927", "254076"),
      htpListingUrl(first, 2).replace("page=2", "page=81"),
      htpSliceUrl(
        first,
        { start: 2016, end: 2016, make: "Kenworth" },
        1,
      ).replace("year_end=2016", "year_end=2017"),
      htpSliceUrl(
        HTP_RETAIL_SUPPLIER,
        { start: 2015, end: 2015, make: null },
        1,
      ),
      htpSliceUrl(first, { start: 2015, end: 2016, make: null }, 1).replace(
        "year_end=2016",
        "year_end=2014",
      ),
      htpSliceUrl(
        first,
        { start: 2016, end: 2016, make: "Kenworth" },
        1,
      ).replace("Kenworth", "Kenworth%2F"),
      htpSliceUrl(first, { start: 2016, end: 2016, make: null }, 1).replace(
        "year_start=2016",
        "year_start=999",
      ),
    ]) {
      const result = await Effect.runPromiseExit(fetchHtpPage(url));
      expect(result._tag).toBe("Failure");
    }
  });
  test("2026-11-22 Crest store page with stray windows-1252 bytes decodes through the client", async () => {
    const crest = HTP_SUPPLIERS.find((s) => s.code === "crest");
    if (!crest) throw new Error("Crest supplier missing");
    // The original bytes declare UTF-8 but carry 0xD7 for the x in "4x4".
    const bytes = fixtureBytes("crest-store");
    expect(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ).toThrow();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async () =>
        new Response(new Uint8Array(bytes), {
          headers: {
            "content-type": "text/html; charset=UTF-8",
            "content-length": String(bytes.byteLength),
          },
        }),
      { preconnect: originalFetch.preconnect },
    );
    try {
      const raw = await Effect.runPromise(fetchHtpPage(htpStoreUrl(crest)));
      expect(raw).toBe(new TextDecoder("utf-8").decode(bytes));
      expect(raw).toContain("4�4");
      expect(parseHtpStore(raw, crest)).toBe(238);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 10000);
  test("2026-11-19 Request Info item control is not a second destination, and year ties overlap pages", () => {
    const live = z
      .object({
        note: z.string(),
        receipts: z.array(
          z
            .object({
              key: z.string(),
              url: z.string(),
              status: z.literal(200),
              bytes: z.number(),
              started: z.number(),
              finished: z.number(),
            })
            .strict(),
        ),
        total: z.number().int().positive(),
        pages: z.record(z.string()),
      })
      .strict()
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./heavytruckparts-test-fixtures/unstable-year-ties.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      );
    const westside = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!westside) throw new Error("West Side supplier missing");
    const page = (n: number, change = (raw: string) => raw) => {
      const raw = live.pages[`westside-desc-${n}`];
      if (raw === undefined) throw new Error("Missing live page " + n);
      return parseHtpPage(htpUnsorted(change(raw)), westside, {
        kind: "listing",
        page: n,
      });
    };
    expect(live.total).toBe(623);
    const [p1, p2, p25] = [page(1), page(2), page(25)];
    expect(p1.records).toHaveLength(25);
    expect(p2.records).toHaveLength(25);
    expect(p25.records).toHaveLength(live.total - 600);
    expect(p1.records[0]?.url).toBe(
      "https://www.heavytruckparts.net/item/Mack/Gr64f/Complete-Vehicle/7641244/1/147606",
    );
    // Native year ties no longer break by item ID, so offset pages overlap.
    // htpRoster treats repeats as traversal overlap and still needs every ID.
    expect(
      p2.records
        .filter((r) => p1.records.some((o) => o.id === r.id))
        .map((r) => r.id)
        .sort(),
    ).toEqual(["146082", "146132"]);
    const inquiry =
      "/item/Mack/Gr64f/Complete-Vehicle/7641244/1/147606?inquiry=true";
    for (const change of [
      (raw: string) =>
        raw.replace(inquiry, inquiry.replace("147606", "147651")),
      (raw: string) => raw.replace("Request Info", "Ask Seller"),
    ])
      expect(() => page(1, change)).toThrow("conflicting destination");
  });
  test("2026-11-21 West Side: an item its year orders both skipped is read from its year slice", () => {
    const live = z
      .object({
        note: z.string(),
        receipts: z.array(z.unknown()),
        checkpoint: z
          .object({
            completed: z.array(z.unknown()),
            pages: z.array(
              z
                .object({
                  direction: z.enum(["DESC", "ASC"]),
                  page: z.number(),
                  records: z.array(z.unknown()),
                })
                .passthrough(),
            ),
          })
          .passthrough(),
        pages: z.record(z.string()),
      })
      .strict()
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./heavytruckparts-test-fixtures/year-gap-fill.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      );
    const westside = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!westside) throw new Error("West Side supplier missing");
    const source = htpStoreSource(westside);
    const record = z.array(htpPageSchema(westside).shape.records.element);
    const saved = (key: string) => {
      const raw = live.pages[key];
      if (raw === undefined) throw new Error("Missing live page " + key);
      return raw;
    };
    // The production run's DESC order (pages 1-25), read as the listing.
    const desc = live.checkpoint.pages
      .filter((p) => p.direction === "DESC")
      .sort((a, b) => a.page - b.page)
      .flatMap((p) => record.parse(p.records));
    expect(desc).toHaveLength(624);
    const listed = new Set(desc.map((r) => r.id));
    expect(listed.size).toBe(565);
    expect(listed.has("129266")).toBe(false);
    // Every item the day's reads showed, including the 2015 year fills.
    const truth = new Map(desc.map((r) => [r.id, r]));
    for (const p of live.checkpoint.pages)
      for (const r of record.parse(p.records)) truth.set(r.id, r);
    for (const r of parseHtpPage(
      htpUnsorted(saved("westside-asc-25")),
      westside,
      {
        kind: "listing",
        page: 25,
      },
    ).records)
      truth.set(r.id, r);
    for (const key of ["westside-y2015-desc-1", "westside-y2015-asc-1"])
      for (const r of HtpStoreCensus.parse(
        saved(key)
          .replaceAll("&amp;SortBy=make&amp;Order=asc", "")
          .replaceAll("&amp;SortBy=make", ""),
        source,
        {
          kind: "slice",
          query: { start: 2015, end: 2015, make: null },
          page: 1,
        },
      ).records)
        truth.set(r.id, r);
    expect(truth.size).toBe(624);
    const rows = [...truth.values()].sort((a, b) => a.id.localeCompare(b.id));
    const pages: HtpPage[] = [];
    for (
      let target = HtpStoreCensus.next(pages, source);
      target;
      target = HtpStoreCensus.next(pages, source)
    ) {
      const t = target;
      const all =
        t.kind === "listing"
          ? desc
          : rows.filter(
              (r) =>
                Number(r.year) >= t.query.start &&
                Number(r.year) <= t.query.end &&
                (t.query.make === null ||
                  new URL(r.url).pathname.split("/")[2] === t.query.make),
            );
      const records = all.slice((t.page - 1) * 25, t.page * 25),
        last = Math.max(1, Math.ceil(all.length / 25));
      pages.push({
        slice: t.kind === "slice" ? t.query : null,
        page: t.page,
        next: records.length === 25,
        last: t.page < last ? last : null,
        records,
      });
    }
    const roster = htpRoster(westside, pages);
    expect(roster).toHaveLength(624);
    expect(roster.some((r) => r.id === "129266")).toBe(true);
    // The saved 2016 Kenworth make page is one complete make slice.
    const kenworth = parseHtpPage(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/westside-kenworth-2016.html.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
      westside,
      {
        kind: "slice",
        query: { start: 2016, end: 2016, make: "Kenworth" },
        page: 1,
      },
    );
    expect(kenworth).toMatchObject({ next: false, last: null });
    expect(kenworth.records.map((r) => r.id).sort()).toEqual(
      rows
        .filter((r) => r.year === "2016" && r.make === "KENWORTH")
        .map((r) => r.id),
    );
  });
  test("2026-12-04 West Side 2023 slice of exactly 25 items links Next to its empty page 2", () => {
    // Live GET 2026-12-04T10:33:20Z of West Side's 2023 slice sorted by make:
    // 25 cards, Next to page 2, no Last. The site links Next from every full
    // page, so the census reads page 2 before it counts the slice.
    const raw = htpUnsorted(
      decodeResponseText(
        gunzipSync(
          readFileSync(
            new URL(
              "./heavytruckparts-test-fixtures/westside-y2023-desc-1-2026-12-04.html.gz",
              import.meta.url,
            ),
          ),
        ),
        HTP_TEXT_DECODING,
      ),
    ).replaceAll("&amp;SortBy=make", "");
    const westside = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!westside) throw new Error("West Side supplier missing");
    const query = { start: 2023, end: 2023, make: null };
    const page = parseHtpPage(raw, westside, { kind: "slice", query, page: 1 });
    expect(page).toMatchObject({ next: true, last: null });
    expect(page.records).toHaveLength(25);
    expect(new Set(page.records.map((r) => r.year))).toEqual(new Set(["2023"]));
    // Next anywhere but this query's page 2 stays structural.
    expect(() =>
      parseHtpPage(
        raw.replace("year_end=2023&amp;page=2", "year_end=2024&amp;page=2"),
        westside,
        { kind: "slice", query, page: 1 },
      ),
    ).toThrow("Next pagination");
    // A make slice of 25 cards links Next as well, so it is read through.
    expect(() =>
      parseHtpPage(raw, westside, {
        kind: "slice",
        query: { ...query, make: "Freightliner" },
        page: 1,
      }),
    ).toThrow("Next pagination");
  });
  test("store and inventory-region failures include bounded HTML diagnostics and census allows three hours", async () => {
    expect(() =>
      parseHtpStore(
        "<html><head><title>Busy Notice</title></head><body><p>Please try again later</p></body></html>",
        first,
      ),
    ).toThrow(
      /HTP rydemore store identity or physical address changed \(missing=.*title="Busy Notice".*snippet="Please try again later"\)/,
    );
    expect(() =>
      parseHtpPage(
        "<html><head><title>Temp Error</title></head><body><p>No search div</p></body></html>",
        first,
        { kind: "listing", page: 22 },
      ),
    ).toThrow(
      /inventory region at .*page=22 is missing or repeated \(regions=0, bytes=\d+, title="Temp Error", snippet="No search div"\)/,
    );
    // Two-hour-old cursor still advances under the three-hour census lifetime.
    const twoHoursAgo = Date.now() - 2 * 3_600_000;
    const base = htpAdvance(
      HeavytruckpartsCursor.initial(),
      read(first.code + "-store"),
    );
    const { checksum: _c, ...baseRest } = base;
    void _c;
    const aged = HeavytruckpartsCursor.checkpoint({
      ...baseRest,
      startedAt: twoHoursAgo,
    });
    const advanced = await Effect.runPromise(
      streamHeavytruckpartsInventory({
        startCursor: aged,
        maxPages: 1,
        readPage: (url) => Effect.succeed(response(url)),
        onBatch: () => Effect.void,
      }),
    );
    expect(advanced.status).toBe("paused");
    expect(advanced.pagesProcessed).toBe(1);
    // Four-hour-old cursor expires cleanly.
    const expired = HeavytruckpartsCursor.checkpoint({
      ...baseRest,
      startedAt: Date.now() - 4 * 3_600_000,
    });
    await expect(
      Effect.runPromise(
        streamHeavytruckpartsInventory({
          startCursor: expired,
          maxPages: 1,
          readPage: (url) => Effect.succeed(response(url)),
          onBatch: () => Effect.void,
        }),
      ),
    ).rejects.toThrow("Three-hour census expired");
  });
});
