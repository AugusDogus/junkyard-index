import { describe, expect, test } from "bun:test";
import { isDurableSourceCursorTerminal } from "./durable-source";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Cause, Effect } from "effect";
import { z } from "zod";
import { validationRejectionKind } from "./ingestion-validation";
import {
  HTP_SUPPLIERS,
  htpCatalogUrl,
  htpStoreUrl,
  htpYearMakeUrl,
  htpYearUrl,
} from "./heavytruckparts-yard-metadata";
import {
  HTP_NO_VIN_SUPPLIER,
  HTP_REJECTED_SUPPLIERS,
  HTP_RETAIL_SUPPLIER,
} from "./heavytruckparts-qualification-fixtures";
import {
  parseHtpCatalog,
  parseHtpStore,
  parseHtpYearFill,
} from "./heavytruckparts-catalog";
import {
  HtpCensusDrift,
  htpExtent,
  htpRoster,
  htpYearPlan,
  type HtpPage,
  type HtpYearFill,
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
import { IngestionSourceFlags } from "./ingestion-source-flags";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { decodeResponseText } from "./ipullupull-response-text";
import type { HtpSupplier } from "./heavytruckparts-yard-metadata";
import {
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-cursor";

// Lossless line dictionary keeps shared HTP page chrome once, including scripts.
const saved = z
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
const bodies = new Map<string, string>();
function fixtureBytes(key: string): Buffer {
  const parts = saved.pages[key];
  if (parts === undefined) throw new Error("Missing saved response " + key);
  return Buffer.concat(
    parts.map((index) => {
      const chunk = saved.chunks[index];
      if (chunk === undefined) throw new Error("Invalid fixture line " + index);
      return Buffer.from(chunk, "base64");
    }),
  );
}
function read(key: string): string {
  const cached = bodies.get(key);
  if (cached !== undefined) return cached;
  // Decode exactly as the client does, so a strict client fails these replays.
  const raw = decodeResponseText(fixtureBytes(key), HTP_TEXT_DECODING);
  bodies.set(key, raw);
  return raw;
}
function census(s: HtpSupplier) {
  const total = parseHtpStore(read(s.code + "-store"), s);
  const pages: HtpPage[] = [];
  for (const direction of ["DESC", "ASC"] as const)
    for (let page = 1; page <= Math.ceil(total / 25); page++)
      pages.push(
        parseHtpCatalog(
          read(`${s.code}-${direction.toLowerCase()}-${page}`),
          s,
          direction,
          page,
          total,
        ),
      );
  expect(parseHtpStore(read(s.code + "-store-closing"), s)).toBe(total);
  return { code: s.code, total, pages, fills: [] };
}
function response(url: string) {
  for (const s of HTP_SUPPLIERS) {
    if (url === htpStoreUrl(s)) return read(s.code + "-store");
    for (const direction of ["DESC", "ASC"] as const)
      for (let page = 1; page <= 80; page++)
        if (url === htpCatalogUrl(s, direction, page))
          return read(`${s.code}-${direction.toLowerCase()}-${page}`);
  }
  throw new Error("Unexpected offline URL " + url);
}
const first = HTP_SUPPLIERS[0];
type HtpRow = HtpPage["records"][number];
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
        snapshot: htpSupplierSnapshot(s, htpRoster(s, c.pages, c.fills)),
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
    const before = htpRoster(ca, c.pages, c.fills);
    expect(before.map((r) => r.vin.length)).toEqual([17, 17, 17, 17]);
    expect(htpSupplierSnapshot(ca, before).vehicles).toHaveLength(4);
    // November 23: the same four items, with no VIN attribute on any card.
    const after = parseHtpCatalog(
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
      ca,
      "DESC",
      1,
      c.total,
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
    const rows = htpRoster(bw, c.pages, c.fills);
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
    const crestRows = htpRoster(crest, cc.pages, cc.fills);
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
      const row = htpRoster(supplier, c.pages, c.fills).find(
        (r) => r.make === native,
      );
      if (!row) throw new Error("Saved make missing: " + native);
      const snapshot = htpSupplierSnapshot({ ...supplier, minimum: 1 }, [row]);
      expect(snapshot.vehicles[0]?.make).toBe(canonical);
    }
  });
  test.each([...HTP_REJECTED_SUPPLIERS])(
    "$code fails its own 10% guard",
    (s) => {
      const c = census(s);
      expect(() =>
        htpSupplierSnapshot(s, htpRoster(s, c.pages, c.fills)),
      ).toThrow("supplier quality failed");
    },
  );
  test("intentional scope exclusions never hide identity rejects or discard CAT road trucks", () => {
    const s = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!s) throw new Error("West Side fixture missing");
    const c = census(s),
      rows = htpRoster(s, c.pages, c.fills);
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
  test("dual orders reject missing pages, duplicate destinations and changing native claims", () => {
    const c = census(first),
      row = c.pages[0]?.records[0];
    if (!row) throw new Error("fixture row missing");
    expect(() => htpRoster(first, c.pages.slice(1), c.fills)).toThrow(
      "year order",
    );
    const changed = c.pages.map((p) =>
      p.direction === "ASC"
        ? {
            ...p,
            records: p.records.map((r) =>
              r.id === row.id ? { ...r, model: r.model + " CHANGED" } : r,
            ),
          }
        : p,
    );
    expect(() => htpRoster(first, changed, c.fills)).toThrow("changed between");
    // The store count cross-checks the listing within the larger of 5 items
    // and 2% of the counter.
    expect(htpExtent(first, c.pages, c.total + 5).items).toBe(c.total);
    expect(() => htpExtent(first, c.pages, c.total + 6)).toThrow(
      "only a 5-item difference (the larger of 5 items and 2% of the store count) is tolerated",
    );
  });
  test("owner, item category, store, pagination and truncation drift stop collection", () => {
    const raw = read(first.code + "-desc-1"),
      total = parseHtpStore(read(first.code + "-store"), first);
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
      expect(() => parseHtpCatalog(bad, first, "DESC", 1, total)).toThrow();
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
        pages: [{ direction: "ASC", page: 1, records: [] }],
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
  }, 15000);
  test("closing count changes and previous-count drift emit no partial source", async () => {
    const initial = HeavytruckpartsCursor.initial();
    let cursor = htpAdvance(initial, read(first.code + "-store"));
    while (cursor.phase === "catalog")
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
      const exit = await Effect.runPromiseExit(
        streamHeavytruckpartsInventory({
          startCursor,
          readPage: (url) => Effect.succeed(page(url)),
          onBatch: () => Effect.die("emitted"),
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
      warning: `HTP ${first.code} store page counts 50 items, but the listing holds 45 through ${htpCatalogUrl(first, "DESC", 2)}; accepted within the 5-item store count tolerance`,
    });
    const gap = await failure(HeavytruckpartsCursor.initial(), storeCount(51));
    expect(gap.message).toContain(
      `HTP ${first.code} store page counts 51 items, but the listing holds 45 through ${htpCatalogUrl(first, "DESC", 2)}; only a 5-item difference (the larger of 5 items and 2% of the store count) is tolerated`,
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
        "page 1 lists no items",
      ],
    ] as const) {
      const broken = await failure(HeavytruckpartsCursor.initial(), page);
      expect(broken.message).toContain(message);
      expect(broken.message).toContain("Inspect saved evidence");
      expect(broken.kind).toBe("deterministic");
    }
    // A later page that turnover emptied ends that year order early, so the
    // two orders disagree: still drift.
    const emptied = await failure(HeavytruckpartsCursor.initial(), (url) =>
      url === htpCatalogUrl(first, "DESC", 2)
        ? response(url).replaceAll(
            'class="product border rounded"',
            'class="card border rounded"',
          )
        : response(url),
    );
    expect(emptied.message).toContain(
      `HTP ${first.code} year orders list 25 and 45 items`,
    );
    expect(emptied.kind).toBe("transient");
    // An empty make page is not read as a page past the last one.
    const lastPage = read(`${first.code}-desc-${Math.ceil(45 / 25)}`);
    const emptyMake = thrown(() =>
      parseHtpYearFill(
        lastPage.replaceAll(
          'class="product border rounded"',
          'class="card border rounded"',
        ),
        first,
        { kind: "make", year: "2005", direction: "DESC", make: "Kenworth" },
      ),
    );
    expect(emptyMake).not.toBeInstanceOf(HtpCensusDrift);
    expect(emptyMake).toHaveProperty(
      "message",
      `HTP ${first.code} make page ${htpYearMakeUrl(first, "2005", "Kenworth")} lists no items, though the year orders showed that make in that year`,
    );
    let closing = htpAdvance(HeavytruckpartsCursor.initial(), store);
    while (closing.phase === "catalog")
      closing = htpAdvance(
        closing,
        response(HeavytruckpartsCursor.nextUrl(closing)),
      );
    const closed = await failure(closing, storeCount(46));
    expect(closed.message).toContain("closing store count changed");
    expect(closed.kind).toBe("transient");
    // Year counts or item details that differ between the two year orders.
    const c = census(first),
      row = c.pages.find((p) => p.direction === "ASC")?.records[0];
    if (!row) throw new Error("fixture row missing");
    const asc = (change: (r: HtpRow) => HtpRow) =>
      c.pages.map((p) =>
        p.direction === "ASC"
          ? {
              ...p,
              records: p.records.map((r) => (r.id === row.id ? change(r) : r)),
            }
          : p,
      );
    for (const pages of [
      asc((r) => ({ ...r, id: "999999999", year: "1901" })),
      asc((r) => ({ ...r, model: r.model + " CHANGED" })),
    ])
      expect(() => htpRoster(first, pages, c.fills)).toThrow(HtpCensusDrift);
    // Ownership and structure changes stay deterministic for the day.
    const foreign = await failure(HeavytruckpartsCursor.initial(), (url) =>
      url === htpCatalogUrl(first, "DESC", 1)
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
      htpCatalogUrl(HTP_RETAIL_SUPPLIER, "DESC", 1),
      htpStoreUrl(first) + "&page=1",
      htpCatalogUrl(first, "ASC", 1) + "&year_start=2000",
      htpCatalogUrl(first, "DESC", 1).replace("4594927", "254076"),
      htpYearUrl(HTP_RETAIL_SUPPLIER, "2015", "DESC", 1),
      htpYearUrl(first, "2015", "DESC", 2),
      htpYearUrl(first, "2015", "ASC", 1).replace(
        "year_end=2015",
        "year_end=2016",
      ),
      htpYearMakeUrl(HTP_RETAIL_SUPPLIER, "2016", "Kenworth"),
      htpYearMakeUrl(first, "2016", "Kenworth") + "&page=2",
      htpYearMakeUrl(first, "2016", "Kenworth").replace(
        "Kenworth",
        "Kenworth%2F",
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
      return parseHtpCatalog(change(raw), westside, "DESC", n, live.total);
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
  test("2026-11-21 West Side year-tie gap reconciles through single-year native fills", () => {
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
        checkpoint: z
          .object({
            checksum: z.string(),
            completed: z.array(
              z
                .object({
                  code: z.string(),
                  total: z.number(),
                  pages: z.array(z.unknown()),
                })
                .strict(),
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
    for (const [index, r] of live.receipts.entries()) {
      const prior = live.receipts[index - 1];
      if (prior) expect(r.started - prior.finished).toBeGreaterThanOrEqual(4);
    }
    const raw = (key: string) => {
      const body = live.pages[key];
      if (body === undefined) throw new Error("Missing live page " + key);
      return body;
    };
    const url = (key: string) => {
      const receipt = live.receipts.find((r) => r.key === key);
      if (!receipt) throw new Error("Missing live receipt " + key);
      return receipt.url;
    };
    const westside = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!westside) throw new Error("West Side supplier missing");
    // Saved production checkpoint, rebound to the current cursor shape. Its
    // pages predate stored pagination; that day's 624 items fill 25 pages,
    // every page before 25 links Next and Last to page 25, and page 25 none.
    const { checksum: _checksum, ...saved } = live.checkpoint;
    void _checksum;
    const paged = (pages: readonly unknown[], total: number) =>
      pages.map((p) => {
        const { page } = z.object({ page: z.number() }).passthrough().parse(p);
        const last = Math.ceil(total / 25);
        return {
          ...z.object({}).passthrough().parse(p),
          next: page < last,
          last: page < last ? last : null,
        };
      });
    const open = z
      .object({ total: z.number(), pages: z.array(z.unknown()) })
      .passthrough()
      .parse(saved);
    let cursor = HeavytruckpartsCursor.checkpoint({
      ...saved,
      pages: paged(open.pages, open.total),
      scope: HeavytruckpartsCursor.initial().scope,
      completed: saved.completed.map((c) => ({
        ...c,
        pages: paged(c.pages, c.total),
        fills: [],
      })),
    });
    if (cursor.phase !== "catalog") throw new Error("Saved catalog expected");
    expect(cursor.total).toBe(624);
    expect(HeavytruckpartsCursor.nextUrl(cursor)).toBe(url("westside-asc-25"));
    const orders = [
      ...cursor.pages,
      parseHtpCatalog(raw("westside-asc-25"), westside, "ASC", 25, 624),
    ];
    // Both complete year orders together still miss one tied 2015 item.
    const union = new Set(orders.flatMap((p) => p.records.map((r) => r.id)));
    expect(union.size).toBe(623);
    expect(union.has("129266")).toBe(false);
    expect(() => htpRoster(westside, orders, [])).toThrow();
    expect(htpYearPlan(westside, orders)).toEqual([
      { kind: "year", year: "2015", direction: "DESC", count: 35 },
      { kind: "year", year: "2015", direction: "ASC", count: 35 },
    ]);
    cursor = htpAdvance(cursor, raw("westside-asc-25"));
    for (const key of ["westside-y2015-desc-1", "westside-y2015-asc-1"]) {
      expect(cursor.phase).toBe("year-fill");
      expect(HeavytruckpartsCursor.nextUrl(cursor)).toBe(url(key));
      cursor = htpAdvance(cursor, raw(key));
    }
    expect(url("westside-y2015-asc-1")).toBe(
      htpYearUrl(westside, "2015", "ASC", 1),
    );
    if (cursor.phase !== "store-closing")
      throw new Error("Year fill should close the store");
    expect(
      HeavytruckpartsCursor.fromWire(HeavytruckpartsCursor.serialize(cursor)),
    ).toEqual(cursor);
    const { pages, fills } = cursor;
    const rows = htpRoster(westside, pages, fills);
    expect(rows).toHaveLength(624);
    expect(rows.some((r) => r.id === "129266")).toBe(true);
    const [desc, asc] = fills;
    if (!desc || !asc) throw new Error("Both 2015 fills expected");
    const repeated = desc.records.find((r) => union.has(r.id));
    if (!repeated) throw new Error("Repeated 2015 item missing");
    expect(() =>
      htpRoster(westside, pages, [
        {
          ...desc,
          records: desc.records.map((r) =>
            r.id === repeated.id ? { ...r, model: r.model + " CHANGED" } : r,
          ),
        },
        asc,
      ]),
    ).toThrow("changed between");
    const withoutGap = fills.map((f) => {
      const other = orders
        .flatMap((p) => p.records)
        .find(
          (r) => r.year === "2015" && !f.records.some((o) => o.id === r.id),
        );
      if (!other) throw new Error("Spare 2015 item missing");
      return {
        ...f,
        records: f.records.map((r) => (r.id === "129266" ? other : r)),
      };
    });
    expect(() => htpRoster(westside, pages, withoutGap)).toThrow("2015");
    // A fill that still misses a tied item may be an unseen make or a tie the
    // fills cannot reach, so a lower count stays deterministic.
    expect(
      thrown(() => htpRoster(westside, pages, withoutGap)),
    ).not.toBeInstanceOf(HtpCensusDrift);
    // A 2015 item sold and a new 2015 item was listed before the DESC fill was
    // read: the fill holds its 25 items, but 2015 now lists one more than the
    // year orders counted, which only a changing catalog can explain.
    const listed = desc.records.map((r) =>
      r.id === repeated.id ? { ...r, id: "999999999" } : r,
    );
    const sold = thrown(() =>
      htpRoster(westside, pages, [{ ...desc, records: listed }, asc]),
    );
    expect(sold).toBeInstanceOf(HtpCensusDrift);
    expect(sold).toHaveProperty(
      "message",
      "HTP westside year 2015 lists 36 of 35 items after year fills",
    );
    expect(() => htpRoster(westside, pages, [desc])).toThrow();
    const closed = htpAdvance(cursor, raw("westside-store"));
    expect(closed.phase).toBe("store-opening");
    expect(closed.completed[1]?.fills).toHaveLength(2);
    // A tied year over two native pages (2016 has 58) splits by native make
    // into single complete pages.
    const all2016 = [
      ...new Map(
        orders
          .flatMap((p) => p.records)
          .filter((r) => r.year === "2016")
          .map((r) => [r.id, r]),
      ).values(),
    ];
    expect(all2016).toHaveLength(58);
    const first2016 = all2016.find((r) => r.make === "KENWORTH"),
      other2016 = all2016.find((r) => r.id !== first2016?.id);
    if (!first2016 || !other2016) throw new Error("2016 items missing");
    const gap2016 = orders.map((p) => ({
      ...p,
      records: p.records.map((r) => (r.id === first2016.id ? other2016 : r)),
    }));
    const slug = (r: { url: string }) =>
      new URL(r.url).pathname.split("/")[2] ?? "";
    const makes = [...new Set(all2016.map(slug))].sort();
    expect(makes).toContain("Western-Star-Tr");
    const split = htpYearPlan(westside, gap2016);
    expect(split).toEqual([
      ...htpYearPlan(westside, orders),
      ...makes.map(
        (make): HtpYearFill => ({
          kind: "make",
          year: "2016",
          direction: "DESC",
          make,
        }),
      ),
    ]);
    const kenworth = parseHtpYearFill(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/westside-kenworth-2016.html.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
      westside,
      { kind: "make", year: "2016", direction: "DESC", make: "Kenworth" },
    );
    expect(kenworth.make).toBe("Kenworth");
    expect(kenworth.records.map((r) => r.id).sort()).toEqual(
      all2016
        .filter((r) => r.make === "KENWORTH")
        .map((r) => r.id)
        .sort(),
    );
    const makeFills = makes.map((make) =>
      make === "Kenworth"
        ? kenworth
        : {
            year: "2016",
            make,
            direction: "DESC" as const,
            records: all2016.filter((r) => slug(r) === make),
          },
    );
    expect(htpRoster(westside, gap2016, [...fills, ...makeFills])).toHaveLength(
      624,
    );
    const withMake = (records: (rows: typeof all2016) => typeof all2016) => [
      ...fills,
      ...makeFills.map((f) =>
        f.make === "Kenworth" ? { ...f, records: records(f.records) } : f,
      ),
    ];
    expect(() =>
      htpRoster(
        westside,
        gap2016,
        withMake((rows) => rows.filter((r) => r.id !== first2016.id)),
      ),
    ).toThrow("2016");
    const foreign = all2016.find((r) => r.make === "FREIGHTLINER");
    if (!foreign) throw new Error("2016 Freightliner missing");
    expect(() =>
      htpRoster(
        westside,
        gap2016,
        withMake((rows) => [...rows, foreign]),
      ),
    ).toThrow("year fills do not match");
    // A make page that paginates is not a single complete page.
    expect(() =>
      parseHtpYearFill(raw("westside-y2015-desc-1"), westside, {
        kind: "make",
        year: "2015",
        direction: "DESC",
        make: "Freightliner",
      }),
    ).toThrow("pagination");
  });
  test("2026-12-04 West Side 2023 year fill of exactly 25 items links Next to its empty page 2", () => {
    // Live GET 2026-12-04T10:33:20Z of htpYearUrl(westside, "2023", "DESC", 1):
    // 25 cards, Next to page 2, no Last. The site links Next from every full page.
    const raw = decodeResponseText(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/westside-y2023-desc-1-2026-12-04.html.gz",
            import.meta.url,
          ),
        ),
      ),
      HTP_TEXT_DECODING,
    );
    const westside = HTP_SUPPLIERS.find((s) => s.code === "westside");
    if (!westside) throw new Error("West Side supplier missing");
    const year = (count: number): HtpYearFill => ({
      kind: "year",
      year: "2023",
      direction: "DESC",
      count,
    });
    const fill = parseHtpYearFill(raw, westside, year(25));
    expect(fill.records).toHaveLength(25);
    expect(new Set(fill.records.map((r) => r.year))).toEqual(new Set(["2023"]));
    // A year of 26 still needs Last to page 2.
    const short = thrown(() => parseHtpYearFill(raw, westside, year(26)));
    expect(short).not.toBeInstanceOf(HtpCensusDrift);
    expect(short).toHaveProperty(
      "message",
      "HTP westside Last pagination disagrees with store count",
    );
    // Next anywhere but this query's page 2 stays structural.
    expect(() =>
      parseHtpYearFill(
        raw.replace("year_end=2023&amp;page=2", "year_end=2024&amp;page=2"),
        westside,
        year(25),
      ),
    ).toThrow("Next pagination");
    // Make fills stay strict: 25 cards plus Next cannot be told from a
    // truncated make page.
    const make = thrown(() =>
      parseHtpYearFill(raw, westside, {
        kind: "make",
        year: "2023",
        direction: "DESC",
        make: "Freightliner",
      }),
    );
    expect(make).not.toBeInstanceOf(HtpCensusDrift);
    expect(make).toHaveProperty(
      "message",
      "HTP westside Next pagination disagrees with store count",
    );
  });
});
