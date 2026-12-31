import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { z } from "zod";
import { fetchDutchersPage, DutchersProviderError } from "./dutchers-client";
import { streamDutchersInventoryWithRequestGate } from "./dutchers-connector";
import { DutchersCursor, DutchersCursorSchema } from "./dutchers-cursor";
import {
  dutchersAnchors,
  dutchersDivs,
  dutchersDocument,
  dutchersHash,
} from "./dutchers-html";
import {
  DUTCHERS_SOURCE,
  DutchersRecordSchema,
  parseDutchersPage,
} from "./dutchers-parser";
import { validationRejectionKind } from "./ingestion-validation";
import { parseDutchersScope, parseDutchersStore } from "./dutchers-scope";
import {
  dutchersExtent,
  dutchersRoster,
  dutchersSnapshot,
  type DutchersCanonicalVehicle,
} from "./dutchers-snapshot";
import {
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  DUTCHERS_STORE_REF,
} from "./dutchers-yard-metadata";
import { htpListingUrl, htpSliceUrl } from "./heavytruckparts-yard-metadata";
import {
  htpReadCensus,
  htpTestSite,
  htpUnsorted,
} from "./heavytruckparts-test-site";

// 100 actual dated documents: scope/store, both complete year orders, both
// closing orders, store/scope closure. Only comments, scripts and styles were
// removed. Original bytes and receipts remain in root-dutchers-htp research.
// Since SortBy truncates (2026-12-05) the census reads the unsorted listing
// and year slices: the opening census reads the opening DESC order as its
// listing, the closing census the closing ASC order, so the two reads list
// items in different orders. Year slices hold the cards of all four orders.
const fixture = z
  .array(z.string())
  .length(100)
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL("./dutchers-test-fixtures/native.json.gz", import.meta.url),
        ),
      ).toString(),
    ),
  );
function raw(index: number): string {
  const body = fixture[index];
  if (body === undefined)
    throw new Error("Missing Dutcher native fixture " + index);
  return body;
}
const span = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => raw(from + i));
const orders = [...span(2, 48), ...span(50, 48)];
const sites = {
  opening: htpTestSite({
    ref: DUTCHERS_STORE_REF,
    store: raw(1),
    listing: span(2, 24).map(htpUnsorted),
    extra: orders,
    cards: DUTCHERS_SOURCE.cards,
  }),
  closing: htpTestSite({
    ref: DUTCHERS_STORE_REF,
    store: raw(98),
    listing: span(74, 24).map(htpUnsorted),
    extra: orders,
    cards: DUTCHERS_SOURCE.cards,
  }),
};
const scope = () => parseDutchersScope(raw(0));
const readPages = (order: "opening" | "closing") =>
  htpReadCensus(DUTCHERS_SOURCE, (url) => {
    const body = sites[order].read(url);
    if (body === null) throw new Error("Unexpected Dutcher URL " + url);
    return body;
  });
// Each saved census is parsed once; every caller gets its own copy.
const censusPages = new Map<string, ReturnType<typeof readPages>>();
function pages(closing = false) {
  const order = closing ? "closing" : "opening";
  const parsed = censusPages.get(order) ?? readPages(order);
  censusPages.set(order, parsed);
  return structuredClone(parsed);
}
const roster = () => dutchersRoster(pages());
function first() {
  const record = pages()[0]?.records[0];
  if (record === undefined) throw new Error("Missing first native donor");
  return record;
}
const listingStart = htpListingUrl(DUTCHERS_STORE_REF, 1);
const closingStarted = (calls: readonly string[]) =>
  calls.filter((u) => u === listingStart).length > 1 ||
  calls.filter((u) => u === DUTCHERS_SCOPE).length > 1;
/**
 * Serves the saved census by URL. The second scope read and every read after
 * the listing's page 1 is read again belong to the closing census.
 */
function reader(
  change?: (body: string, url: string, closing: boolean) => string,
  calls: string[] = [],
) {
  return {
    calls,
    readPage: (url: string) => {
      calls.push(url);
      const closing = closingStarted(calls);
      const body =
        url === DUTCHERS_SCOPE
          ? raw(closing ? 99 : 0)
          : sites[closing ? "closing" : "opening"].read(url);
      return body === null
        ? Effect.fail(
            new DutchersProviderError({
              operation: "saved replay",
              cause: "Unexpected native control " + url,
            }),
          )
        : Effect.succeed(change?.(body, url, closing) ?? body);
    },
  };
}
/** Emission happens only after the closing scope read. */
const closed = (calls: readonly string[]) =>
  calls.at(-1) === DUTCHERS_SCOPE &&
  calls.filter((u) => u === DUTCHERS_SCOPE).length === 2;
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
async function replay(
  input: ReturnType<typeof reader>,
  onBatch: (vehicles: DutchersCanonicalVehicle[]) => Effect.Effect<void>,
  maxPages = 16,
  cursor = DutchersCursor.initial(),
) {
  for (let i = 0; i < 400; i++) {
    const result = await Effect.runPromise(
      streamDutchersInventoryWithRequestGate(
        { startCursor: cursor, maxPages, readPage: input.readPage, onBatch },
        gate,
      ),
    );
    if (result.status === "complete") return result;
    cursor = DutchersCursor.parse(JSON.parse(JSON.stringify(result.cursor)));
  }
  throw new Error("Dutcher replay failed to terminate");
}
/** The 16-page chunks before the first closing read. */
async function readOpening() {
  const input = reader();
  let opening = { cursor: DutchersCursor.initial(), calls: [...input.calls] };
  for (;;) {
    const result = await Effect.runPromise(
      streamDutchersInventoryWithRequestGate(
        {
          startCursor: opening.cursor,
          maxPages: 16,
          readPage: input.readPage,
          onBatch: () => Effect.die("emitted before the closing census"),
        },
        gate,
      ),
    );
    if (closingStarted(input.calls)) return opening;
    opening = {
      cursor: DutchersCursor.parse(JSON.parse(JSON.stringify(result.cursor))),
      calls: [...input.calls],
    };
  }
}
let opening: ReturnType<typeof readOpening> | undefined;
/** A reader and cursor at the end of the opening census, for a site that is
 * unchanged until its closing census. The chunks before that census are the
 * same for every such site, so they are read once and each test continues
 * from its own copy. */
async function atClosing(change?: Parameters<typeof reader>[0]) {
  const { cursor, calls } = structuredClone(await (opening ??= readOpening()));
  return { input: reader(change, calls), cursor };
}

describe("Dutcher heavy division complete native census", () => {
  test("replays both censuses before emitting 579 unique NY donor vehicles", async () => {
    const { input, cursor } = await atClosing(),
      batches: DutchersCanonicalVehicle[][] = [];
    const result = await replay(
      input,
      (vehicles) =>
        Effect.sync(() => {
          expect(closed(input.calls)).toBe(true);
          batches.push(vehicles);
        }),
      16,
      cursor,
    );
    expect(input.calls.filter((u) => u.includes("SortBy"))).toEqual([]);
    const calls = input.calls.length;
    expect(result.status).toBe("complete");
    expect(result.count).toBe(579);
    expect(result.accounting).toEqual({
      recordsProcessed: 587,
      recordsExcluded: 0,
      recordsRejected: 7,
      duplicateVehicles: 1,
    });
    expect(new Set(result.observedVins)).toEqual(
      new Set([
        "3ALACXD22LDLY9806",
        "1FVACXFC4LHKZ0503",
        "3ALACWD21LDME1173",
        "3ALDCXFE1LDKV4207",
      ]),
    );
    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]).toMatchObject({
      source: "dutchers",
      stateAbbr: "NY",
      stockNumber: null,
      color: null,
      availableDate: null,
      section: null,
      row: null,
      space: null,
    });
    expect(batches[0]?.some((v) => result.observedVins.includes(v.vin))).toBe(
      false,
    );
    const resumed = await Effect.runPromise(
      streamDutchersInventoryWithRequestGate(
        {
          startCursor: result.cursor,
          readPage: input.readPage,
          onBatch: () => Effect.fail("duplicate emission"),
        },
        gate,
      ),
    );
    expect(resumed.count).toBe(0);
    expect(input.calls).toHaveLength(calls);
  });

  test("a store counter that lags the listing within the tolerance reaches the run warnings", async () => {
    const lagging = reader((body, url) =>
      url === DUTCHERS_STORE
        ? body.replace("Complete Vehicle - 587", "Complete Vehicle - 580")
        : body,
    );
    const result = await replay(lagging, () => Effect.void);
    expect(result.status).toBe("complete");
    expect(result.count).toBe(579);
    expect(result.warnings[0]).toBe(
      `Dutcher store page counts 580 items, but the listing holds 587 through ${htpListingUrl(DUTCHERS_STORE_REF, 24)}; accepted within the 12-item store count tolerance`,
    );
    // A counter beyond the tolerance rejects with both counts.
    await expect(
      replay(
        reader((body, url) =>
          url === DUTCHERS_STORE
            ? body.replace("Complete Vehicle - 587", "Complete Vehicle - 574")
            : body,
        ),
        () => Effect.die("emitted"),
      ),
    ).rejects.toThrow(
      `Dutcher store page counts 574 items, but the listing holds 587 through ${htpListingUrl(DUTCHERS_STORE_REF, 24)}; only a 12-item difference`,
    );
  });

  // The 100-control serialized checkpoint replay can exceed five seconds in CI.
  test("resumes one native GET per checksum-protected checkpoint without partial emission", async () => {
    const input = reader();
    let emitted = 0;
    const result = await replay(
      input,
      (vehicles) =>
        Effect.sync(() => {
          expect(closed(input.calls)).toBe(true);
          emitted += vehicles.length;
        }),
      1,
    );
    expect(result.status).toBe("complete");
    expect(emitted).toBe(579);
  }, 15_000);

  test("requires a complete census and the independent total, and two differently ordered reads agree", () => {
    expect(() => dutchersRoster(pages().slice(0, 24))).toThrow("incomplete");
    // The store count cross-checks the listing within the larger of 5 items
    // and 2% of the counter: 12 items for both 575 and 574.
    expect(dutchersExtent(pages(), 575).items).toBe(587);
    expect(() => dutchersExtent(pages(), 574)).toThrow(
      "only a 12-item difference (the larger of 5 items and 2% of the store count) is tolerated",
    );
    expect(roster()).toHaveLength(587);
    expect(dutchersHash(roster())).toBe(
      dutchersHash(dutchersRoster(pages(true))),
    );
    // Last follows the listing; a target that fits neither the listing nor
    // the store counter rejects.
    const listing = { kind: "listing", page: 1 } as const;
    const moved = parseDutchersPage(
      htpUnsorted(raw(2)).replaceAll("page=24", "page=23"),
      listing,
    );
    expect(moved.last).toBe(23);
    expect(() => dutchersExtent([moved, ...pages().slice(1)], 587)).toThrow(
      "Last pagination disagrees with the listing and the store count",
    );
    expect(() =>
      parseDutchersPage(htpUnsorted(raw(2)).replace("</html>", ""), listing),
    ).toThrow("truncated");
  });

  test("keeps scope uncertainty in the rejection denominator and preserves native reasons and valid identity", () => {
    const snapshot = dutchersSnapshot(roster(), scope());
    const uncertain = snapshot.rejects.filter(
      (r) => r.reason === "unresolved-native-scope",
    );
    expect(uncertain.map((r) => r.record.id).sort()).toEqual([
      "11208",
      "11482",
      "9015",
      "9226",
    ]);
    expect(
      uncertain.every(
        (r) =>
          r.vin !== null && r.nativeReason?.startsWith("FOR SALE. $95,000"),
      ),
    ).toBe(true);
    expect(
      snapshot.rejects
        .filter((r) => r.reason === "required-identity")
        .map((r) => [r.record.id, r.record.vin])
        .sort(),
    ).toEqual([
      ["5309", "1FUJAHAV71J07100"],
      ["596", "1XPALBOX1PN332805"],
      ["702", "1GBJ6C136F407393"],
    ]);
    expect(snapshot.accounting.recordsExcluded).toBe(0);
    expect(
      snapshot.accounting.recordsRejected /
        snapshot.accounting.recordsProcessed,
    ).toBeLessThan(0.1);
  });

  test("retains native item-bound photos and nulls vendor logos without deriving stock from tag", () => {
    const records = roster(),
      snapshot = dutchersSnapshot(records, scope());
    const native = records.find((r) => r.id === "12872");
    if (!native) throw new Error("Missing actual HX520 donor");
    expect(native.imageUrl).toContain("_3987345_1_12872_1.webp");
    expect(
      snapshot.vehicles.find((v) => v.vin === native.vin)?.stockNumber,
    ).toBeNull();
    expect(records.some((r) => r.imageUrl === null)).toBe(true);
    expect(
      DutchersRecordSchema.safeParse({ ...native, engine: "C15" }).success,
    ).toBe(false);
    expect(
      DutchersRecordSchema.safeParse({
        ...native,
        imageUrl: "https://other.example/photo.jpg",
      }).success,
    ).toBe(false);
    expect(() =>
      parseDutchersPage(
        htpUnsorted(raw(2)).replaceAll("/3987345/1/", "/3987345/2/"),
        { kind: "listing", page: 1 },
      ),
    ).toThrow("foreign");
  });

  test("fails required-field, duplicate and conflicting-VIN quality without invented values", () => {
    const records = roster(),
      base = first();
    expect(() =>
      dutchersSnapshot(
        records.map((r, i) => (i < 60 ? { ...r, vin: "missing" } : r)),
        scope(),
      ),
    ).toThrow("rejection");
    expect(() =>
      dutchersSnapshot(
        records.slice(0, 20).map((r) => ({
          ...r,
          year: base.year,
          make: base.make,
          model: base.model,
          vin: base.vin,
        })),
        scope(),
      ),
    ).toThrow("duplicate");
    expect(() =>
      dutchersSnapshot([base, { ...base, id: "99999", year: "2001" }], scope()),
    ).toThrow("conflict");
  });

  test("rejects checkpoint corruption and missing page prefixes before issuing any request", async () => {
    expect(
      DutchersCursorSchema.safeParse({
        ...DutchersCursor.initial(),
        startedAt: 1,
      }).success,
    ).toBe(false);
    expect(() =>
      DutchersCursor.checkpoint({
        ...DutchersCursor.initial(),
        phase: "opening",
        total: 587,
        scope: scope(),
        pages: [
          { slice: null, page: 2, next: true, last: 24, records: [first()] },
        ],
      }),
    ).toThrow("frontier");
    const input = reader();
    await expect(
      Effect.runPromise(
        streamDutchersInventoryWithRequestGate(
          { maxPages: 0, readPage: input.readPage, onBatch: () => Effect.void },
          gate,
        ),
      ),
    ).rejects.toThrow("budget");
    expect(input.calls).toHaveLength(0);
  });

  test("aborts changed closing identities without emitting the otherwise valid opening roster", async () => {
    const vin = first().vin;
    const { input, cursor } = await atClosing((body, url, closing) =>
      closing && url.includes("year_start")
        ? body.replace(vin, "1HTMMAAL78H000001")
        : body,
    );
    let emitted = 0;
    await expect(
      replay(
        input,
        (vehicles) =>
          Effect.sync(() => {
            emitted += vehicles.length;
          }),
        16,
        cursor,
      ),
    ).rejects.toThrow();
    expect(emitted).toBe(0);
  });

  test("checks closing traversal Last links against the listing and the store count", async () => {
    const { input, cursor } = await atClosing((body, url, closing) =>
      closing && url === htpListingUrl(DUTCHERS_STORE_REF, 1)
        ? body.replaceAll("page=24", "page=23")
        : body,
    );
    let emitted = 0;
    await expect(
      replay(
        input,
        (vehicles) =>
          Effect.sync(() => {
            emitted += vehicles.length;
          }),
        16,
        cursor,
      ),
    ).rejects.toThrow(
      "Last pagination disagrees with the listing and the store count",
    );
    expect(emitted).toBe(0);
  });

  test("aborts an altered closing scope assertion or unsupported explicit retail cohort", async () => {
    const { input, cursor } = await atClosing((body, url, closing) =>
      closing && url === DUTCHERS_SCOPE
        ? body.replaceAll(
            "vehicles purchased for Parts",
            "vehicles purchased for Retail",
          )
        : body,
    );
    let emitted = 0;
    await expect(
      replay(
        input,
        (vehicles) =>
          Effect.sync(() => {
            emitted += vehicles.length;
          }),
        16,
        cursor,
      ),
    ).rejects.toThrow("scope");
    expect(emitted).toBe(0);
    expect(() =>
      parseDutchersScope(
        raw(0).replaceAll(
          "2020 Freightliner M2 106",
          "2021 Freightliner M2 106",
        ),
      ),
    ).toThrow("retail/rebuildable");
  });

  test("a saved single-year slice of 25 items links Next to its page 2, which the census reads", () => {
    const saved = z
      .object({
        store: z.string(),
        "year-2015": z.string(),
        receipt: z.string(),
      })
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./dutchers-test-fixtures/year-range.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      );
    expect(parseDutchersStore(saved.store)).toBe(587);
    const html = dutchersDocument(saved["year-2015"]);
    const cards = dutchersDivs(html, "product");
    expect(cards).toHaveLength(25);
    expect(cards.every((card) => /<h3[^>]*>\s*2015 /.test(card))).toBe(true);
    const next = dutchersAnchors(html).filter(
      (anchor) => anchor.text === "Next",
    );
    expect(next.length).toBeGreaterThan(0);
    expect(
      next.every(
        (anchor) =>
          anchor.href ===
          "https://www.heavytruckparts.net/search/Any/Any/Complete-Vehicle?fltpc=3987345&store=1&year_start=2015&year_end=2015&page=2",
      ),
    ).toBe(true);
    expect(
      roster().filter((record) => record.year === "2015").length,
    ).toBeGreaterThan(25);
    const query = { start: 2015, end: 2015, make: null };
    expect(next[0]?.href).toBe(htpSliceUrl(DUTCHERS_STORE_REF, query, 2));
    expect(
      parseDutchersPage(saved["year-2015"], { kind: "slice", query, page: 1 }),
    ).toMatchObject({ next: true });
  });

  test.each([200, 403])(
    "waits 1.5 completed seconds before another GET after HTTP %i",
    async (status) => {
      const respond = Object.assign(
        async () =>
          new Response("<html><body></body></html>", {
            status,
            headers: { "Content-Type": "text/html" },
          }),
        { preconnect: globalThis.fetch.preconnect },
      );
      const fetcher = spyOn(globalThis, "fetch").mockImplementation(respond);
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(
              Effect.gen(function* () {
                yield* Effect.either(fetchDutchersPage(DUTCHERS_STORE, gate));
                yield* Effect.either(fetchDutchersPage(DUTCHERS_STORE, gate));
              }),
            );
            yield* TestClock.adjust("1499 millis");
            expect(fetcher).toHaveBeenCalledTimes(1);
            yield* TestClock.adjust("1 millis");
            expect(fetcher).toHaveBeenCalledTimes(2);
            yield* TestClock.adjust("1500 millis");
            yield* Fiber.join(fiber);
          }).pipe(Effect.provide(TestContext.TestContext)),
        );
      } finally {
        fetcher.mockRestore();
      }
    },
  );

  test("HTTP boundary preserves 403, never retries, and rejects unrelated URLs before fetch", async () => {
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Access denied", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      await expect(
        Effect.runPromise(fetchDutchersPage(DUTCHERS_STORE, gate)),
      ).rejects.toThrow("403");
      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(
        Effect.runPromise(
          fetchDutchersPage(
            "https://www.heavytruckparts.net/search.php?fltpc=2141372&store=1",
            gate,
          ),
        ),
      ).rejects.toThrow("outside");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("HTTP 302 redirect reports compact refusal and redirect headers without following or retrying", async () => {
    const response = new Response("", {
      status: 302,
      headers: {
        location: "https://dutchersinc.com/bot-check/",
        server: "nginx",
        via: "1.1 varnish (Varnish/5.2)",
        "cf-ray": "abc123-ORD",
        "cf-mitigated": "challenge",
        "x-sucuri-id": "12001",
        "x-varnish": "159187296",
        "content-type": "text/html; charset=UTF-8",
      },
    });
    const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(fetchDutchersPage(DUTCHERS_SCOPE, gate)),
          );
          yield* TestClock.adjust("1500 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left.message).toContain(
          "Expected complete unredirected HTML HTTP 200, received 302 (location=https://dutchersinc.com/bot-check/, server=nginx, via=1.1 varnish (Varnish/5.2), cf-ray=abc123-ORD, cf-mitigated=challenge, x-sucuri-id=12001, x-varnish=159187296, content-type=text/html; charset=UTF-8)",
        );
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(response.body?.locked).toBe(false);
    } finally {
      fetcher.mockRestore();
    }
  });

  // 2026-11-29 07:00 UTC: one gzip catalog body stopped before </html>. The
  // reader cannot check Content-Length under Content-Encoding, so the client
  // must fail the request (a step retry) before the parser rejects the day.
  test.each([
    ["incomplete", raw(2).slice(0, raw(2).lastIndexOf("</body>"))],
    ["complete", raw(2)],
  ] as const)("a %s gzip catalog body", async (kind, body) => {
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          new Response(body, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=UTF-8",
              "Content-Encoding": "gzip",
            },
          }),
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.either(
              fetchDutchersPage(htpListingUrl(DUTCHERS_STORE_REF, 7), gate),
            ),
          );
          yield* TestClock.adjust("1500 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestContext.TestContext)),
      );
      if (kind === "complete") {
        expect(result._tag).toBe("Right");
        if (result._tag === "Right") expect(result.right).toBe(body);
        return;
      }
      expect(result._tag).toBe("Left");
      if (result._tag !== "Left") return;
      expect(result.left.message).toContain("ended before </html>");
      expect(validationRejectionKind(result.left)).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("2026-11-19 Request Info item control parses, and year ties overlap adjacent pages", () => {
    const live = z
      .object({
        note: z.string(),
        receipts: z.array(
          z.object({ key: z.string(), status: z.literal(200) }),
        ),
        pages: z.record(z.string()),
      })
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./dutchers-test-fixtures/unstable-year-ties.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      );
    const [first, second] = [1, 2].map((page) => {
      const raw = live.pages[`dutchers-desc-${page}`];
      if (raw === undefined) throw new Error("Missing live page " + page);
      return parseDutchersPage(htpUnsorted(raw), { kind: "listing", page });
    });
    if (!first || !second) throw new Error("Missing parsed live pages");
    expect(first.records).toHaveLength(25);
    expect(second.records).toHaveLength(25);
    expect(first.records[0]?.vin).toBe("1XPCD49X1TD794754");
    // dutchersRoster treats repeats as traversal overlap and still needs every ID.
    expect(
      second.records
        .filter((r) => first.records.some((o) => o.id === r.id))
        .map((r) => r.id)
        .sort(),
    ).toEqual(["11515", "12314"]);
  });
});
