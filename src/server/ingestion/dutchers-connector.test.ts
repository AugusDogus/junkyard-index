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
import { DutchersRecordSchema, parseDutchersCatalog } from "./dutchers-parser";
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
  dutchersCatalogUrl,
} from "./dutchers-yard-metadata";

// 100 actual dated documents: scope/store, both complete year orders, both
// closing orders, store/scope closure. Only comments, scripts and styles were
// removed. Original bytes and receipts remain in root-dutchers-htp research.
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
const scope = () => parseDutchersScope(raw(0));
const total = () => parseDutchersStore(raw(1));
const pages = (closing = false) =>
  (["DESC", "ASC"] as const).flatMap((direction, d) =>
    Array.from({ length: 24 }, (_, i) =>
      parseDutchersCatalog(
        raw((closing ? 50 : 2) + d * 24 + i),
        direction,
        i + 1,
        total(),
      ),
    ),
  );
const roster = () => dutchersRoster(pages());
function first() {
  const record = pages()[0]?.records[0];
  if (record === undefined) throw new Error("Missing first native donor");
  return record;
}
function reader(change?: (body: string, index: number) => string) {
  const controls = (["DESC", "ASC"] as const).flatMap((d) =>
    Array.from({ length: 24 }, (_, i) => dutchersCatalogUrl(d, i + 1)),
  );
  const urls = [
    DUTCHERS_SCOPE,
    DUTCHERS_STORE,
    ...controls,
    ...controls,
    DUTCHERS_STORE,
    DUTCHERS_SCOPE,
  ];
  const calls: string[] = [];
  return {
    calls,
    readPage: (url: string) => {
      const index = calls.length;
      calls.push(url);
      return urls[index] !== url
        ? Effect.fail(
            new DutchersProviderError({
              operation: "saved replay",
              cause: "Unexpected native control " + url,
            }),
          )
        : Effect.succeed(change?.(raw(index), index) ?? raw(index));
    },
  };
}
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
async function replay(
  input: ReturnType<typeof reader>,
  onBatch: (vehicles: DutchersCanonicalVehicle[]) => Effect.Effect<void>,
  maxPages = 16,
) {
  let cursor = DutchersCursor.initial();
  for (let i = 0; i < 100; i++) {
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

describe("Dutcher heavy division complete native census", () => {
  test("replays all 100 controls before emitting 579 unique NY donor vehicles", async () => {
    const input = reader(),
      batches: DutchersCanonicalVehicle[][] = [];
    const result = await replay(input, (vehicles) =>
      Effect.sync(() => {
        expect(input.calls).toHaveLength(100);
        batches.push(vehicles);
      }),
    );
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
    expect(input.calls).toHaveLength(100);
  });

  // The 100-control serialized checkpoint replay can exceed five seconds in CI.
  test("resumes one native GET per checksum-protected checkpoint without partial emission", async () => {
    const input = reader();
    let emitted = 0;
    const result = await replay(
      input,
      (vehicles) =>
        Effect.sync(() => {
          expect(input.calls).toHaveLength(100);
          emitted += vehicles.length;
        }),
      1,
    );
    expect(result.status).toBe("complete");
    expect(emitted).toBe(579);
  }, 15_000);

  test("requires both full orders and the independent total despite repeated native page destinations", () => {
    expect(() => dutchersRoster(pages().slice(0, 24))).toThrow("page");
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
    const moved = parseDutchersCatalog(
      raw(2).replaceAll("page=24", "page=23"),
      "DESC",
      1,
      587,
    );
    expect(moved.last).toBe(23);
    expect(() => dutchersExtent([moved, ...pages().slice(1)], 587)).toThrow(
      "Last pagination disagrees with the listing and the store count",
    );
    expect(() =>
      parseDutchersCatalog(raw(2).replace("</html>", ""), "DESC", 1, 587),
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
      parseDutchersCatalog(
        raw(2).replaceAll("/3987345/1/", "/3987345/2/"),
        "DESC",
        1,
        587,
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
          {
            ...pages()[0],
            direction: "DESC",
            page: 2,
            next: true,
            last: 24,
            records: [first()],
          },
        ],
      }),
    ).toThrow("prefix");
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
    const input = reader((body, index) =>
      index === 50 ? body.replace(vin, "1HTMMAAL78H000001") : body,
    );
    let emitted = 0;
    await expect(
      replay(input, (vehicles) =>
        Effect.sync(() => {
          emitted += vehicles.length;
        }),
      ),
    ).rejects.toThrow();
    expect(emitted).toBe(0);
  });

  test("checks closing traversal Last links against the listing and the store count", async () => {
    const input = reader((body, index) =>
      index === 50 ? body.replaceAll("page=24", "page=23") : body,
    );
    let emitted = 0;
    await expect(
      replay(input, (vehicles) =>
        Effect.sync(() => {
          emitted += vehicles.length;
        }),
      ),
    ).rejects.toThrow(
      "Last pagination disagrees with the listing and the store count",
    );
    expect(emitted).toBe(0);
  });

  test("aborts an altered closing scope assertion or unsupported explicit retail cohort", async () => {
    const input = reader((body, index) =>
      index === 99
        ? body.replaceAll(
            "vehicles purchased for Parts",
            "vehicles purchased for Retail",
          )
        : body,
    );
    let emitted = 0;
    await expect(
      replay(input, (vehicles) =>
        Effect.sync(() => {
          emitted += vehicles.length;
        }),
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

  test("saved single-year search still needs pagination and cannot cover the store", () => {
    const saved = z
      .object({
        robots: z.string(),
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
    expect(saved.robots).toContain("Crawl-delay: 4");
    expect(saved.robots).toContain("Disallow: *?*page=*");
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
  });

  test.each([200, 403])(
    "waits four completed seconds before another GET after HTTP %i",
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
            yield* TestClock.adjust("3999 millis");
            expect(fetcher).toHaveBeenCalledTimes(1);
            yield* TestClock.adjust("1 millis");
            expect(fetcher).toHaveBeenCalledTimes(2);
            yield* TestClock.adjust("4 seconds");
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
              fetchDutchersPage(dutchersCatalogUrl("DESC", 7), gate),
            ),
          );
          yield* TestClock.adjust("4 seconds");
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
        total: z.number().int().positive(),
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
      return parseDutchersCatalog(raw, "DESC", page, live.total);
    });
    if (!first || !second) throw new Error("Missing parsed live pages");
    expect(live.total).toBe(592);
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
