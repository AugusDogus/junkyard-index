import { afterEach, expect, test } from "bun:test";
import { expectVinplusRequestHeaders } from "./vinplus-request-headers.test-support";
import { Effect, Either } from "effect";
import { soakLittletonInventory } from "../../../scripts/soak-littleton";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { streamLittletonInventoryWithRequestGate } from "./littleton-connector";
import { LittletonCursor, LittletonCursorSchema } from "./littleton-cursor";
import { littletonPairKey, type LittletonRecord } from "./littleton-parser";
import {
  littletonTestAnalytics,
  littletonTestConfig,
  littletonTestInventory,
  littletonTestOwner,
  littletonTestRecord,
  littletonTestSearch,
} from "./littleton-test-fixtures";
import type { LittletonCanonicalVehicle } from "./littleton-transform";
import { validationRejectionKind } from "./ingestion-validation";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { runWithQueuedHost } from "./provider-host-test-support";
import {
  LITTLETON_ANALYTICS_URL,
  LITTLETON_CONFIG_URL,
  LITTLETON_EMBED_URL,
  LITTLETON_INVENTORY_URL,
  LITTLETON_ORIGIN,
  LITTLETON_SEARCH_URL,
  LITTLETON_YARD,
} from "./littleton-yard-metadata";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
const second = {
  ...littletonTestRecord,
  stock: "STK056375",
  vin: "2HNYD18845H540310",
  model: "TL",
};
type Kind = "owner" | "inventory" | "config" | "analytics" | "search";
function mock(
  options: {
    records?: readonly LittletonRecord[];
    searches?: Map<string, readonly LittletonRecord[]>;
    rewrite?: (body: string, kind: Kind, ordinal: number) => string;
    response?: (body: string, kind: Kind) => Response;
    onRequest?: (url: string) => void;
  } = {},
) {
  const records = options.records ?? [littletonTestRecord, second];
  const requests: Kind[] = [];
  let contexts = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      expectVinplusRequestHeaders(
        input,
        init,
        LITTLETON_EMBED_URL,
        "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
      );
      const url = input instanceof Request ? input.url : String(input);
      options.onRequest?.(url);
      let kind: Kind;
      let body: string;
      if (url === LITTLETON_ORIGIN + "/") {
        kind = "owner";
        contexts++;
        body = littletonTestOwner;
      } else if (url === LITTLETON_INVENTORY_URL) {
        kind = "inventory";
        body = littletonTestInventory(records);
      } else if (url === LITTLETON_CONFIG_URL) {
        kind = "config";
        body = littletonTestConfig;
      } else if (url === LITTLETON_ANALYTICS_URL) {
        kind = "analytics";
        body = littletonTestAnalytics(records);
      } else if (url === LITTLETON_SEARCH_URL) {
        kind = "search";
        expect(init?.method).toBe("POST");
        const query: unknown = JSON.parse(
          typeof init?.body === "string" ? init.body : "",
        );
        if (
          typeof query !== "object" ||
          query === null ||
          !("make" in query) ||
          !("model" in query) ||
          typeof query.make !== "string" ||
          typeof query.model !== "string"
        )
          throw new Error("Unexpected query");
        const pair = { make: query.make, model: query.model };
        const expectedQuery = {
          ...pair,
          yard_id: "littleton_u_pull_it",
          year_min: null,
          year_max: null,
          language: "en",
          location_id: null,
        };
        expect(query).toEqual(expectedQuery);
        body = littletonTestSearch(
          options.searches?.get(littletonPairKey(pair)) ??
            records.filter(
              (r) => r.make === pair.make && r.model === pair.model,
            ),
          pair,
        );
      } else throw new Error("Unsaved Littleton request " + url);
      requests.push(kind);
      body = options.rewrite?.(body, kind, contexts) ?? body;
      return (
        options.response?.(body, kind) ??
        new Response(body, {
          headers: {
            "content-type":
              kind === "owner" || kind === "inventory"
                ? "text/html"
                : "application/json",
          },
        })
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}
const run = (
  cursor: LittletonCursor = LittletonCursor.initial,
  maxPages = 16,
  onBatch: (
    batch: LittletonCanonicalVehicle[],
  ) => Effect.Effect<void, Error> = () => Effect.void,
) =>
  Effect.runPromise(
    streamLittletonInventoryWithRequestGate(
      { startCursor: cursor, maxPages, onBatch },
      gate,
    ),
  );

test("Littleton attributes website and VinPlus requests to its yard at dispatch", async () => {
  const requests = mock({
    onRequest(url) {
      expect(crawlYardForOrigin(new URL(url).origin)).toBe(LITTLETON_YARD.code);
    },
  });
  await crawlTraffic.run(new CrawlTraffic(), () => run(undefined, 1));
  expect(requests).toEqual([
    "owner",
    "inventory",
    "config",
    "analytics",
    "search",
  ]);
});

test("Littleton resumes serialized cumulative coverage and excludes agreeing cross-query hits", async () => {
  const requests = mock({
    searches: new Map([
      [littletonPairKey(second), [littletonTestRecord, second]],
    ]),
  });
  const vehicles: LittletonCanonicalVehicle[] = [];
  const callback = (batch: LittletonCanonicalVehicle[]) =>
    Effect.sync(() => {
      vehicles.push(...batch);
    });
  const first = await run(undefined, 1, callback);
  expect(first.status).toBe("paused");
  expect(first.cursor.phase).toBe("queries");
  const cursor = LittletonCursorSchema.parse(
    JSON.parse(JSON.stringify(first.cursor)),
  );
  const last = await run(cursor, 1, callback);
  expect(last).toMatchObject({
    status: "complete",
    count: 1,
    pagesProcessed: 1,
    accounting: {
      recordsProcessed: 2,
      recordsExcluded: 1,
      recordsRejected: 0,
      duplicateVehicles: 0,
    },
  });
  expect(vehicles.map((r) => r.vin)).toEqual([
    littletonTestRecord.vin,
    second.vin,
  ]);
  expect(requests.filter((r) => r === "search")).toHaveLength(2);
  expect(requests.filter((r) => r === "owner")).toHaveLength(3);
  const count = requests.length;
  expect((await run(last.cursor)).pagesProcessed).toBe(0);
  expect(requests).toHaveLength(count);
});

test.each([0, 33, 1.5, Number.NaN])(
  "Littleton rejects invalid query budget %s before requests",
  async (budget) => {
    const requests = mock();
    await expect(run(undefined, budget)).rejects.toThrow("query budget");
    expect(requests).toEqual([]);
  },
);
test("Littleton callbacks fail without mutating the caller checkpoint", async () => {
  mock();
  const first = await run(undefined, 1);
  const saved = JSON.stringify(first.cursor);
  await expect(
    run(first.cursor, 1, () => Effect.fail(new Error("staging failed"))),
  ).rejects.toThrow("staging failed");
  expect(JSON.stringify(first.cursor)).toBe(saved);
});
test.each([
  [
    "missing own-query stock",
    new Map([[littletonPairKey(second), [littletonTestRecord]]]),
  ],
  [
    "conflicting repeated record",
    new Map([
      [
        littletonPairKey(second),
        [{ ...littletonTestRecord, color: "WHITE" }, second],
      ],
    ]),
  ],
  [
    "foreign stock",
    new Map([[littletonPairKey(second), [{ ...second, stock: "STK999999" }]]]),
  ],
  [
    "conflicting source year",
    new Map([[littletonPairKey(second), [{ ...second, year: 2006 }]]]),
  ],
  [
    "duplicate valid VIN",
    new Map([
      [littletonPairKey(second), [{ ...second, vin: littletonTestRecord.vin }]],
    ]),
  ],
  [
    "position conflict",
    new Map([[littletonPairKey(second), [{ ...second, vehicleRow: "99" }]]]),
  ],
  [
    "arrival conflict",
    new Map([
      [
        littletonPairKey(second),
        [{ ...second, dateAdded: "2026-11-05T12:00:00" }],
      ],
    ]),
  ],
] as const)(
  "Littleton blocks %s before chunk callbacks",
  async (_label, searches) => {
    mock({ searches });
    let callbacks = 0;
    await expect(
      run(undefined, 16, () =>
        Effect.sync(() => {
          callbacks++;
        }),
      ),
    ).rejects.toThrow("prior inventory is preserved");
    expect(callbacks).toBe(0);
  },
);
test("Littleton checks opening and closing context and durable counters", async () => {
  mock();
  const first = await run(undefined, 1);
  if (first.cursor.phase !== "queries")
    throw new Error("Expected query checkpoint");
  expect(
    LittletonCursorSchema.safeParse({
      ...first.cursor,
      nextQuery: first.cursor.nextQuery + 1,
    }).success,
  ).toBe(false);
  expect(
    LittletonCursorSchema.safeParse({ ...first.cursor, seen: [] }).success,
  ).toBe(false);
  mock({
    rewrite: (body, kind) =>
      kind === "inventory" ? body.replace("<td>35</td>", "<td>36</td>") : body,
  });
  await expect(run(first.cursor)).rejects.toThrow("changed during the crawl");
  mock({
    rewrite: (body, kind, ordinal) =>
      kind === "config" && ordinal === 2
        ? body.replace('"photos_enabled":false', '"photos_enabled":true')
        : body,
  });
  let callbacks = 0;
  await expect(
    run(undefined, 16, () =>
      Effect.sync(() => {
        callbacks++;
      }),
    ),
  ).rejects.toThrow("prior inventory is preserved");
  expect(callbacks).toBe(0);
});

test("Littleton marks a yard publishing mid-crawl as transient drift so the source retries the same day", async () => {
  const rejection = (cursor?: LittletonCursor, maxPages?: number) =>
    run(cursor, maxPages).then(
      () => {
        throw new Error("Expected a Littleton rejection");
      },
      (error: unknown) => error,
    );
  mock();
  const first = await run(undefined, 1);
  if (first.cursor.phase !== "queries")
    throw new Error("Expected query checkpoint");
  // Counts that stop reconciling after the crawl bound its snapshot are drift.
  mock({
    rewrite: (body, kind) =>
      kind === "analytics"
        ? littletonTestAnalytics([littletonTestRecord])
        : body,
  });
  const unreconciled = await rejection(first.cursor);
  expect(String(unreconciled)).toContain(
    "Official stock/year table (2 stocks) does not reconcile with native active inventory counts (1 stock); year 2005: table 2, counts 1",
  );
  expect(validationRejectionKind(unreconciled)).toBe("transient");

  mock({
    rewrite: (body, kind) =>
      kind === "inventory" ? body.replace("<td>35</td>", "<td>36</td>") : body,
  });
  const resumed = await rejection(first.cursor);
  expect(String(resumed)).toContain("changed during the crawl");
  expect(validationRejectionKind(resumed)).toBe("transient");

  // A vehicle moved rows between the opening and closing context reads.
  mock({
    rewrite: (body, kind, ordinal) =>
      kind === "inventory" && ordinal === 2
        ? body.replace("<td>35</td>", "<td>36</td>")
        : body,
  });
  const closing = await rejection();
  expect(String(closing)).toContain("changed during the crawl");
  expect(validationRejectionKind(closing)).toBe("transient");
  // A drift retry is automatic, so the wrapper does not also ask a reader
  // to inspect the native source.
  for (const error of [unreconciled, resumed, closing])
    expect(String(error)).not.toContain("Inspect the native source");
});

const deferral = (cursor?: LittletonCursor) =>
  run(cursor).then(
    () => {
      throw new Error("Expected a deferred Littleton chunk");
    },
    (error: unknown) => {
      const deferred = ProviderChunkClock.deferralOf(error);
      if (!(deferred instanceof ProviderNotReadyDeferred)) throw error;
      // A deferral is not a rejection, so it costs none of the day's attempts.
      expect(validationRejectionKind(error)).toBeNull();
      return deferred.message;
    },
  );

test("Littleton waits to start while VinPlus counts trail the website table (Nov 25 regression)", async () => {
  // On Nov 25 the website table gained the Nov 24 arrivals and dropped
  // departures, while the VinPlus year counts kept the earlier snapshot for
  // over four hours, so every attempt that day was rejected.
  const arrival = {
    ...littletonTestRecord,
    stock: "STK056952",
    year: 2009,
    make: "BMW",
    model: "3 SERIES",
    vin: "WBAPH57589NL79011",
  };
  const departed = { ...second, stock: "STK045001", year: 1992 };
  const table = [littletonTestRecord, second, arrival];
  const earlierSnapshot = [littletonTestRecord, second, departed];
  const requests = mock({
    records: table,
    rewrite: (body, kind) =>
      kind === "analytics" ? littletonTestAnalytics(earlierSnapshot) : body,
  });
  let callbacks = 0;
  const message = await deferral();
  expect(message).toContain(
    "Official stock/year table (3 stocks) does not reconcile with native active inventory counts (3 stocks); year 1992: table 0, counts 1; year 2009: table 1, counts 0",
  );
  expect(message).toContain("waits for them to agree");
  expect(message).toContain("retries this chunk after its deferral delay");
  expect(requests).not.toContain("search");

  // The exact guard still decides: once the counts settle, the crawl runs.
  mock({ records: table });
  const result = await run(undefined, 16, () =>
    Effect.sync(() => {
      callbacks++;
    }),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(3);
  expect(callbacks).toBe(1);
});

test("Littleton keeps waiting on a truncated table rather than accepting it", async () => {
  // A table that lost whole make/model pairs is never queried for them, so
  // only the counts catch it. It never reconciles, so the crawl never starts.
  const requests = mock({
    records: [littletonTestRecord],
    rewrite: (body, kind) =>
      kind === "analytics"
        ? littletonTestAnalytics([littletonTestRecord, second])
        : body,
  });
  expect(await deferral()).toContain(
    "Official stock/year table (1 stock) does not reconcile with native active inventory counts (2 stocks)",
  );
  expect(requests).not.toContain("search");
});

test("Littleton defers a SiteGround bot challenge instead of failing the attempt", async () => {
  // Nov 22 and Nov 25 07:00: the website answered HTTP 202 mid-crawl and the
  // step's quick retries all saw the same challenge.
  // The saved SiteGround page identifies itself in its body; its header is
  // checked separately.
  const page = await Bun.file(
    new URL("./fixtures/pullnsave-yard-list-challenge.html", import.meta.url),
  ).text();
  const challenge =
    (target: Kind, answer: "header" | "page") => (body: string, kind: Kind) =>
      kind === target
        ? new Response(
            answer === "page"
              ? page
              : "<html><title>Robot Challenge Screen</title></html>",
            {
              status: 202,
              headers: {
                "content-type": "text/html",
                ...(answer === "header" ? { "sg-captcha": "challenge" } : {}),
              },
            },
          )
        : new Response(body, {
            headers: {
              "content-type":
                kind === "owner" || kind === "inventory"
                  ? "text/html"
                  : "application/json",
            },
          });
  mock({ response: challenge("owner", "header") });
  expect(await deferral()).toContain(
    "https://littletonupullit.com/ answered with SiteGround's bot challenge (HTTP 202)",
  );
  mock();
  const first = await run(undefined, 1);
  if (first.cursor.phase !== "queries")
    throw new Error("Expected query checkpoint");
  mock({ response: challenge("inventory", "page") });
  expect(await deferral(first.cursor)).toContain(
    LITTLETON_INVENTORY_URL + " answered with SiteGround's bot challenge",
  );
  // A 202 without SiteGround's challenge marker is still an unexpected answer.
  mock({
    response: (body) =>
      new Response(body, {
        status: 202,
        headers: { "content-type": "text/html" },
      }),
  });
  await expect(run()).rejects.toThrow(
    "received 202 without SiteGround's bot challenge",
  );
});

test("Littleton rejects corrupted prior VINs, native fingerprints and receipt hashes before requests", async () => {
  mock();
  const first = await run(undefined, 1);
  if (first.cursor.phase !== "queries")
    throw new Error("Expected query checkpoint");
  const cursor = first.cursor;
  const corrupted = {
    ...cursor,
    seen: cursor.seen.map((entry, index) =>
      index === 0
        ? { ...entry, vin: "11111111111111111", hash: "f".repeat(64) }
        : entry,
    ),
    receipts: cursor.receipts.map((receipt, index) =>
      index === 0 ? { ...receipt, hash: "e".repeat(64) } : receipt,
    ),
  };
  expect(LittletonCursorSchema.safeParse(corrupted).success).toBe(false);
  const requests = mock();
  await expect(run(corrupted)).rejects.toThrow("validated Littleton cursor");
  expect(requests).toEqual([]);
});
test("Littleton applies the 10% rejection cap cumulatively and retains valid rejected VINs", async () => {
  const records = Array.from({ length: 10 }, (_, i) => ({
    ...littletonTestRecord,
    stock: "STK" + String(60000 + i).padStart(6, "0"),
    vin: "2HNYD18845H" + String(540300 + i),
  }));
  const native = records.map((r, i) =>
    i === 9 ? { ...r, model: "Unknown" } : r,
  );
  mock({
    records,
    searches: new Map([[littletonPairKey(littletonTestRecord), native]]),
  });
  const result = await run();
  expect(result.count).toBe(9);
  const rejected = records[9];
  if (!rejected) throw new Error("Missing expected rejected fixture");
  expect(result.observedVins).toEqual([rejected.vin]);
  expect(result.accounting?.recordsRejected).toBe(1);
  mock({
    records,
    searches: new Map([
      [
        littletonPairKey(littletonTestRecord),
        native.map((r, i) => (i === 8 ? { ...r, vin: "INVALID" } : r)),
      ],
    ]),
  });
  await expect(run()).rejects.toThrow("10% rejection limit");
});
const responseBoundaries: ResponseInit[] = [
  { status: 206, headers: { "content-type": "text/html" } },
  {
    status: 200,
    headers: { "content-type": "text/html", "content-range": "bytes 0-5/500" },
  },
  { status: 200, headers: { "content-type": "application/json" } },
  {
    status: 200,
    headers: { "content-type": "text/html", "content-length": "1" },
  },
];
test.each(responseBoundaries)(
  "Littleton rejects incomplete or wrong HTTP boundaries (%#) without retry",
  async (init) => {
    const requests = mock({ response: (body) => new Response(body, init) });
    await expect(run()).rejects.toThrow("prior inventory is preserved");
    expect(requests).toEqual(["owner"]);
  },
);
test("Littleton HTTP 429 defers the chunk through the shared refusal path without retry", async () => {
  const requests = mock({
    response: (body) =>
      new Response(body, {
        status: 429,
        headers: { "content-type": "text/html" },
      }),
  });
  const error = await run().then(
    () => null,
    (error: unknown) => error,
  );
  const deferral = ProviderChunkClock.deferralOf(error);
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  // The run keeps the VinPlus lane while it waits, so it waits briefly.
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    delayMs: 5 * 60_000,
    doubling: true,
    limitMs: 15 * 60_000,
    retryAfterMs: 0,
  });
  expect(String(error)).toContain("HTTP 429");
  expect(requests).toEqual(["owner"]);
});
test("Littleton rejects foreign response destinations", async () => {
  mock({
    response: (body) => {
      const response = new Response(body, {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", { value: "https://example.com/" });
      return response;
    },
  });
  await expect(run()).rejects.toThrow("verified endpoint");
});

test("Littleton soak aggregates complete coverage and preserves a bounded partial checkpoint", async () => {
  mock();
  const complete = await soakLittletonInventory((cursor, budget) =>
    run(cursor, budget),
  );
  expect(complete).toMatchObject({
    status: "complete",
    count: 2,
    pagesProcessed: 2,
    cursor: { source: "littleton", phase: "complete" },
    accounting: {
      recordsProcessed: 2,
      recordsExcluded: 0,
      recordsRejected: 0,
      duplicateVehicles: 0,
    },
  });
  mock();
  const partial = await soakLittletonInventory(
    (cursor, budget) => run(cursor, budget),
    1,
  );
  expect(partial).toMatchObject({
    status: "paused",
    count: 1,
    pagesProcessed: 1,
    cursor: { source: "littleton", phase: "queries", nextQuery: 1 },
  });
});

test("Littleton soak rejects stalled chunks and invalid total query budgets", async () => {
  mock();
  await expect(
    soakLittletonInventory((cursor, budget) => run(cursor, budget), 0),
  ).rejects.toThrow("query budget");
  await expect(
    soakLittletonInventory(async (cursor) => ({
      source: "littleton",
      status: "paused",
      cursor,
      count: 0,
      pagesProcessed: 0,
      errors: [],
    })),
  ).rejects.toThrow("no query progress");
});

test("Littleton completes a crawl when every VinPlus turn waits minutes", async () => {
  // About 20 sources share the VinPlus lease at 07:00, so each turn waits
  // about 2.5 minutes. A resumed terminal chunk used to need five turns
  // (config, analytics, last search, closing config, closing analytics) and
  // hit the wall limit.
  const records = Array.from({ length: 6 }, (_, i) => ({
    ...littletonTestRecord,
    stock: "STK" + String(60000 + i).padStart(6, "0"),
    vin: "2HNYD18845H" + String(540300 + i),
    model: "MODEL " + String.fromCharCode(65 + i),
  }));
  const requests = mock({ records });
  let cursor: LittletonCursor = LittletonCursor.initial;
  let vehicles: LittletonCanonicalVehicle[] = [];
  const chunks: { status: string; elapsedMs: number }[] = [];
  while (cursor.phase !== "complete" && chunks.length < 8) {
    const chunk = await runWithQueuedHost(
      streamLittletonInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: 16,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles = [...vehicles, ...batch];
            }),
        },
        gate,
      ),
      { turnWaitMs: 150_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    chunks.push({
      status: chunk.result.right.status,
      elapsedMs: chunk.elapsedMs,
    });
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
    cursor = LittletonCursorSchema.parse(
      JSON.parse(JSON.stringify(chunk.result.right.cursor)),
    );
  }
  expect(cursor.phase).toBe("complete");
  expect(vehicles).toHaveLength(6);
  // Every chunk returns well inside an 800 s function started inline late.
  expect(chunks.every((chunk) => chunk.elapsedMs <= 6 * 60_000)).toBe(true);
  // The closing context still follows the last search.
  expect(requests.slice(-5)).toEqual([
    "search",
    "owner",
    "inventory",
    "config",
    "analytics",
  ]);
}, 120_000);
