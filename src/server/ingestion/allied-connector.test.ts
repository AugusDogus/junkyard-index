import { expect, test } from "bun:test";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import { inventoryHtmlAttribute } from "./inventory-html";
import {
  alliedFixture,
  alliedFixtureContract,
  alliedValue,
} from "./allied-test-fixtures";
import { AlliedCursor, ALLIED_MAX_TOTAL_BYTES } from "./allied-cursor";
import {
  streamAlliedInventory,
  streamAlliedInventoryThroughBrowser,
  streamAlliedInventoryWithTransport,
} from "./allied-connector";
import { ALLIED_BROWSER_LANDING } from "./allied-client";
import {
  DocumentTransport,
  type BrowserDocumentPage,
  type BrowserSessions,
} from "./document-transport";
import { AlliedResult } from "./allied-result";
import { ALLIED_ORIGIN, alliedClass, alliedElements } from "./allied-html";
import { runWithQueuedHost } from "./provider-host-test-support";

// Reduce real native directories for traversal tests only. The census test
// separately verifies the entire 45-make graph without reducing its controls.
function only(raw: string, href: string): string {
  return raw.replace(
    /(<a\b[^>]*>)[\s\S]*?<\/a>/gi,
    (literal: string, tag: string) =>
      !(inventoryHtmlAttribute(tag, "class") ?? "")
        .split(/\s+/)
        .includes("iis-center-block") ||
      inventoryHtmlAttribute(tag, "href") === href
        ? literal
        : "",
  );
}
function harness() {
  const docs = new Map([
    [ALLIED_ORIGIN + "/", alliedFixture("owner")],
    [ALLIED_ORIGIN + "/latest-arrivals/", alliedFixture("arrivals")],
    [
      ALLIED_ORIGIN + "/parts/",
      only(alliedFixture("makes"), ALLIED_ORIGIN + "/parts/ACURA"),
    ],
    [
      ALLIED_ORIGIN + "/parts/ACURA",
      only(
        alliedFixture("models-acura"),
        "//alliedautowrecking.com/parts/ACURA/ILX/",
      ),
    ],
    [ALLIED_ORIGIN + "/parts/ACURA/ILX/", alliedFixture("model-ilx")],
  ]);
  const requests: string[] = [];
  const batches: string[][] = [];
  return {
    docs,
    requests,
    batches,
    options: {
      contract: alliedFixtureContract,
      previousUniqueInventory: null,
      readPage: (
        url: string,
      ): Effect.Effect<string, ReturnType<typeof AlliedResult.error>> => {
        requests.push(url);
        const raw = docs.get(url);
        return raw === undefined
          ? Effect.fail(
              AlliedResult.error("saved fixture", "No fixture for " + url),
            )
          : Effect.succeed(raw);
      },
      onBatch: (vehicles: { vin: string }[]) =>
        Effect.sync(() => {
          batches.push(vehicles.map((v) => v.vin));
        }),
    },
  };
}
test("Allied resumes the native graph and waits for genuine closing controls before emission", async () => {
  const h = harness();
  const first = await Effect.runPromise(
    streamAlliedInventory({ ...h.options, maxPages: 4 }),
  );
  expect(first.status).toBe("paused");
  expect(first.cursor.phase).toBe("models");
  expect(h.batches).toEqual([]);
  const wire = alliedValue(
    AlliedCursor.serialize(first.cursor, alliedFixtureContract),
  );
  const cursor = alliedValue(
    AlliedCursor.fromWire(wire, alliedFixtureContract),
  );
  const result = await Effect.runPromise(
    streamAlliedInventory({ ...h.options, startCursor: cursor, maxPages: 4 }),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(40);
  expect(h.requests).toHaveLength(8);
  expect(h.batches).toHaveLength(1);
  expect(result.warnings.join(" ")).toContain("not a yard total");
});
test("Allied rejects closing graph drift and protects the published inventory", async () => {
  const h = harness();
  const first = await Effect.runPromise(
    streamAlliedInventory({ ...h.options, maxPages: 4 }),
  );
  const second = await Effect.runPromise(
    streamAlliedInventory({
      ...h.options,
      startCursor: first.cursor,
      maxPages: 2,
    }),
  );
  h.docs.set(
    ALLIED_ORIGIN + "/parts/",
    only(alliedFixture("makes"), ALLIED_ORIGIN + "/parts/ACURA").replace(
      ">11</span>",
      ">12</span>",
    ),
  );
  const result = await Effect.runPromise(
    Effect.either(
      streamAlliedInventory({ ...h.options, startCursor: second.cursor }),
    ),
  );
  expect(result._tag).toBe("Left");
  expect(h.batches).toEqual([]);
});
test("Allied rejects changed contracts and corrupted cursors before making requests", async () => {
  const h = harness();
  const initial = AlliedCursor.initial(alliedFixtureContract);
  const result = await Effect.runPromise(
    Effect.either(
      streamAlliedInventory({
        ...h.options,
        startCursor: { ...initial, checksum: "0".repeat(64) },
      }),
    ),
  );
  expect(result._tag).toBe("Left");
  expect(h.requests).toEqual([]);
  expect(
    AlliedCursor.parse(initial, {
      ...alliedFixtureContract,
      minimumUniqueInventory: 2,
    }).ok,
  ).toBe(false);
});

test("Allied callbacks cannot mutate the validated inventory count", async () => {
  const h = harness();
  const first = await Effect.runPromise(
    streamAlliedInventory({ ...h.options, maxPages: 4 }),
  );
  const result = await Effect.runPromise(
    streamAlliedInventory({
      ...h.options,
      startCursor: first.cursor,
      maxPages: 4,
      onBatch: (vehicles) =>
        Effect.sync(() => {
          vehicles.length = 0;
        }),
    }),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(40);
  expect(result.accounting.recordsProcessed).toBe(40);
});

test("Allied applies the unchanged previous complete inventory drift guard before callbacks", async () => {
  for (const previousUniqueInventory of [80, 81]) {
    const h = harness();
    const options = { ...h.options, previousUniqueInventory };
    const first = await Effect.runPromise(
      streamAlliedInventory({ ...options, maxPages: 4 }),
    );
    const result = await Effect.runPromise(
      Effect.either(
        streamAlliedInventory({
          ...options,
          startCursor: first.cursor,
          maxPages: 4,
        }),
      ),
    );
    expect(result._tag).toBe(previousUniqueInventory === 80 ? "Right" : "Left");
    expect(h.batches).toHaveLength(previousUniqueInventory === 80 ? 1 : 0);
  }
});

test("Allied accepts a one-car empty model page and refuses larger badged empties", async () => {
  const ilx = alliedFixture("model-ilx");
  const deck = alliedElements(ilx, "div", (tag) =>
    alliedClass(tag, "card-deck"),
  )[0];
  if (!deck) throw new Error("Saved ILX card deck missing");
  const empty = ilx.replace(
    deck.body,
    '<div class="alert alert-warning" role="alert"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>',
  );
  const model = ALLIED_ORIGIN + "/parts/ACURA/ILX/";
  const make = ALLIED_ORIGIN + "/parts/ACURA";
  const crawl = async (h: ReturnType<typeof harness>) => {
    let cursor: unknown = undefined;
    for (;;) {
      const chunk = await Effect.runPromise(
        Effect.either(
          streamAlliedInventory({ ...h.options, startCursor: cursor }),
        ),
      );
      if (Either.isLeft(chunk) || chunk.right.status === "complete")
        return chunk;
      cursor = chunk.right.cursor;
    }
  };

  const oneCar = harness();
  oneCar.docs.set(model, empty);
  expect(Either.isRight(await crawl(oneCar))).toBe(true);
  expect(oneCar.batches.flat().length).toBeGreaterThan(0);

  for (const badge of [2, 10, "make"] as const) {
    const h = harness();
    if (badge === "make") h.docs.set(make, empty);
    else {
      const menu = h.docs.get(make) ?? "";
      const changed = menu.replace(
        /(parts\/ACURA\/ILX\/"[\s\S]*?<span\b[^>]*>\s*)1(\s*<\/span>)/,
        `$1${badge}$2`,
      );
      expect(changed).not.toBe(menu);
      h.docs.set(make, changed);
      h.docs.set(model, empty);
    }
    const outcome = await crawl(h);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(outcome.left.message).toContain(
        badge === "make"
          ? "make /parts/ACURA advertises 11 donors but its model directory is an explicit"
          : `model /parts/ACURA/ILX/ advertises ${badge} donors but /parts/ACURA/ILX/ returned an explicit`,
      );
      expect(outcome.left.message).toContain("Prior inventory is preserved");
    }
    expect(h.batches).toEqual([]);
  }
});

function emptiedIlx() {
  const ilx = alliedFixture("model-ilx");
  const deck = alliedElements(ilx, "div", (tag) =>
    alliedClass(tag, "card-deck"),
  )[0];
  if (!deck) throw new Error("Saved ILX card deck missing");
  return ilx.replace(
    deck.body,
    '<div class="alert alert-warning" role="alert"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>',
  );
}

async function crawlToEnd(options: ReturnType<typeof harness>["options"]) {
  let cursor: unknown = undefined;
  for (;;) {
    const chunk = await Effect.runPromise(
      Effect.either(streamAlliedInventory({ ...options, startCursor: cursor })),
    );
    if (Either.isLeft(chunk) || chunk.right.status === "complete") return chunk;
    cursor = chunk.right.cursor;
  }
}

test("Allied refuses another model's empty page", async () => {
  for (const heading of ["HONDA CIVIC", "PLYMOUTH PASS/", "ACURA ILX HYBRID"]) {
    const h = harness();
    const page = emptiedIlx();
    const changed = page.replace(
      /(<h1\b[^>]*>[^<]*?Used\s+)ACURA ILX/,
      `$1${heading}`,
    );
    expect(changed).not.toBe(page);
    h.docs.set(ALLIED_ORIGIN + "/parts/ACURA/ILX/", changed);
    const outcome = await crawlToEnd(h.options);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome))
      expect(outcome.left.message).toContain("heading does not name ACURA ILX");
    expect(h.batches).toEqual([]);
  }
});

test("Allied lets only the sold one-car model leave the closing menus", async () => {
  const make = ALLIED_ORIGIN + "/parts/ACURA";
  const directory = ALLIED_ORIGIN + "/parts/";
  const badge = (path: string, from: number, to: number) => (raw: string) => {
    const changed = raw.replace(
      new RegExp(`(${path}"[\\s\\S]*?<span\\b[^>]*>\\s*)${from}(\\s*</span>)`),
      `$1${to}$2`,
    );
    expect(changed).not.toBe(raw);
    return changed;
  };
  const cases = [
    // The model badge and its make badge each drop by the one sold car.
    {
      publishes: true,
      empty: true,
      closing: {
        [make]: badge("parts/ACURA/ILX/", 1, 0),
        [directory]: badge("parts/ACURA", 11, 10),
      },
    },
    // The model leaves its menu altogether.
    { publishes: true, empty: true, closing: { [make]: () => emptiedIlx() } },
    {
      publishes: false,
      empty: true,
      closing: { [directory]: badge("parts/ACURA", 11, 9) },
    },
    {
      publishes: false,
      empty: true,
      closing: { [make]: badge("parts/ACURA/ILX/", 1, 2) },
    },
    // Without an empty model page, the same drop is ordinary drift.
    {
      publishes: false,
      empty: false,
      closing: { [make]: badge("parts/ACURA/ILX/", 1, 0) },
    },
  ];
  for (const { publishes, empty, closing } of cases) {
    const h = harness();
    if (empty) h.docs.set(ALLIED_ORIGIN + "/parts/ACURA/ILX/", emptiedIlx());
    const changes = new Map<string, (raw: string) => string>(
      Object.entries(closing),
    );
    const seen = new Set<string>();
    const outcome = await crawlToEnd({
      ...h.options,
      readPage: (url: string) => {
        const change = seen.has(url) ? changes.get(url) : undefined;
        seen.add(url);
        const read = h.options.readPage(url);
        return change ? Effect.map(read, change) : read;
      },
    });
    expect(Either.isRight(outcome)).toBe(publishes);
    if (Either.isLeft(outcome))
      expect(outcome.left.message).toContain("closing graph drift");
    expect(h.batches.flat().length > 0).toBe(publishes);
  }
});

test("Allied treats a zero-badge make leaving the closing menu as drift", async () => {
  const h = harness();
  const directory = ALLIED_ORIGIN + "/parts/";
  const original = h.docs.get(directory) ?? "";
  const added = original.replace(
    /<a\b[^>]*parts\/ACURA"[\s\S]*?<\/a>/,
    (link) =>
      link +
      link
        .replaceAll("ACURA", "ZZZ")
        .replace(/(<span\b[^>]*>\s*)11(\s*<\/span>)/, "$10$2"),
  );
  expect(added).not.toBe(original);
  h.docs.set(ALLIED_ORIGIN + "/parts/ZZZ", emptiedIlx());
  let reads = 0;
  const outcome = await crawlToEnd({
    ...h.options,
    readPage: (url: string) => {
      if (url === directory) h.docs.set(directory, reads++ ? original : added);
      return h.options.readPage(url);
    },
  });
  expect(Either.isLeft(outcome)).toBe(true);
  if (Either.isLeft(outcome))
    expect(outcome.left.message).toContain("closing graph drift");
});

test("Allied reserves a full response allowance before another GET", async () => {
  const h = harness();
  const first = await Effect.runPromise(
    streamAlliedInventory({ ...h.options, maxPages: 4 }),
  );
  const checkpoint = alliedValue(
    AlliedCursor.checkpoint(
      { ...first.cursor, bytes: ALLIED_MAX_TOTAL_BYTES - 1 },
      alliedFixtureContract,
    ),
  );
  const before = h.requests.length;
  const result = await Effect.runPromise(
    Effect.either(
      streamAlliedInventory({ ...h.options, startCursor: checkpoint }),
    ),
  );
  expect(result._tag).toBe("Left");
  expect(h.requests).toHaveLength(before);
  expect(h.batches).toEqual([]);
});

test("Allied chunk deadline interrupts a stalled reader before publication", async () => {
  const h = harness();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        streamAlliedInventory({ ...h.options, readPage: () => Effect.never }),
      );
      yield* TestClock.adjust("3 minutes");
      return yield* Effect.either(Fiber.join(fiber));
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result._tag).toBe("Left");
  if (result._tag === "Left")
    expect(result.left.message).toContain("3m limit");
  expect(h.batches).toEqual([]);
});

test("Allied keeps advancing when every shared host turn waits minutes", async () => {
  // About 20 URG sources share one lease at 07:00, so each turn waits about
  // 2.5 minutes. The old four-minute wall deadline counted that queue time and
  // failed every chunk before it could return its first page's checkpoint.
  const h = harness();
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = (input instanceof Request ? input.url : String(input))
        .replaceAll("%28", "(")
        .replaceAll("%29", ")");
      fetched.push(url);
      const raw = h.docs.get(url);
      if (raw === undefined) throw new Error("Unexpected Allied request");
      return new Response(raw, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  try {
    let cursor: unknown = undefined;
    const pages: number[] = [];
    let status = "paused";
    while (status !== "complete" && pages.length < 8) {
      const chunk = await runWithQueuedHost(
        streamAlliedInventoryWithTransport(
          {
            contract: h.options.contract,
            previousUniqueInventory: null,
            onBatch: h.options.onBatch,
            startCursor: cursor,
            maxPages: 4,
          },
          DocumentTransport.nativeLazy,
        ),
        { turnWaitMs: 60_000 },
      );
      if (Either.isLeft(chunk.result)) throw chunk.result.left;
      pages.push(chunk.result.right.pagesProcessed);
      status = chunk.result.right.status;
      cursor = chunk.result.right.cursor;
      // Every chunk returns its checkpoint and releases each lease in time.
      expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
      expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
    }
    expect(status).toBe("complete");
    expect(pages).toEqual([2, 2, 2, 2]);
    expect(fetched).toHaveLength(8);
    expect(h.batches).toHaveLength(1);
  } finally {
    globalThis.fetch = original;
  }
}, 120_000);

/** A browser session page serving Allied's edge landing and saved documents
 * over in-page fetch. Direct top-level navigations under `/parts/` fail with
 * the HTTP 429 self-navigating interstitial that evicts CDP response bodies. */
function servingBrowser(docs: Map<string, string>) {
  const reads: string[] = [];
  const events: string[] = [];
  let current = "about:blank";
  const lookup = (url: string) => {
    const raw = docs.get(url.replaceAll("%28", "(").replaceAll("%29", ")"));
    if (raw === undefined) throw new Error("Unexpected Allied read " + url);
    return raw;
  };
  const headers: [string, string][] = [
    ["content-type", "text/html; charset=UTF-8"],
  ];
  const page: BrowserDocumentPage = {
    url: () => current,
    goto: async (url) => {
      reads.push("navigate " + url);
      current = url;
      const request = {
        redirectedFrom: () => null,
        response: async () => response,
      };
      if (url === ALLIED_BROWSER_LANDING) {
        const response = {
          status: () => 200,
          url: () => url,
          headersArray: async () => [
            { name: "content-type", value: "text/plain" },
          ],
          body: async () => Buffer.from("fl=1\n"),
          request: () => request,
        };
        return response;
      }
      const response = {
        status: () => 429,
        url: () => url,
        headersArray: async () => [
          { name: "content-type", value: "text/html; charset=utf-8" },
          { name: "x-urg-check", value: "parts" },
        ],
        body: async () => {
          throw new Error(
            "body: Protocol error (Network.getResponseBody): No resource with given identifier found",
          );
        },
        request: () => request,
      };
      return response;
    },
    evaluate: async (_run, request) => {
      reads.push("fetch " + request.url);
      return {
        status: 200,
        url: request.url,
        redirected: false,
        headers,
        body: Buffer.from(lookup(request.url)).toString("base64"),
      };
    },
    cancel: async () => undefined,
  };
  const sessions: BrowserSessions = {
    provider: "kernel",
    lease: Effect.acquireRelease(
      Effect.sync(() => {
        events.push("lease");
      }),
      () =>
        Effect.sync(() => {
          events.push("release");
        }),
    ),
    create: async () => {
      events.push("create");
      return { id: "s", wsEndpoint: "wss://browser/s" };
    },
    stop: async () => {
      events.push("stop");
    },
    connect: async () => ({ page, close: async () => undefined }),
  };
  return { sessions, reads, events };
}

test("Allied reads through its browser session via edge landing and same-origin fetch across chunks", async () => {
  // From December 8, 2026 every native request from Vercel got Cloudflare's
  // "Sorry, you have been blocked" page with HTTP 403, and top-level
  // navigations under /parts/ without a same-origin Referer get HTTP 429
  // (x-urg-check: parts) whose inline script evicts CDP's response body.
  const h = harness();
  const original = globalThis.fetch;
  const native: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      native.push(input instanceof Request ? input.url : String(input));
      return new Response(
        "<html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>",
        { status: 403, headers: { "content-type": "text/html" } },
      );
    },
    { preconnect: original.preconnect },
  );
  try {
    const firstBrowser = servingBrowser(h.docs);
    const firstChunk = await runWithQueuedHost(
      streamAlliedInventoryThroughBrowser(
        {
          contract: h.options.contract,
          previousUniqueInventory: null,
          onBatch: h.options.onBatch,
          maxPages: 4,
        },
        firstBrowser.sessions,
      ),
      { turnWaitMs: 0 },
    );
    if (Either.isLeft(firstChunk.result)) throw firstChunk.result.left;
    expect(firstChunk.result.right.pagesProcessed).toBe(4);
    expect(native).toEqual([]);
    expect(firstBrowser.reads[0]).toBe("navigate " + ALLIED_BROWSER_LANDING);
    expect(firstBrowser.reads.slice(1)).toHaveLength(4);
    expect(
      firstBrowser.reads.slice(1).every((r) => r.startsWith("fetch ")),
    ).toBe(true);
    // One session per chunk, stopped before its lease is released.
    expect(firstBrowser.events).toEqual(["lease", "create", "stop", "release"]);

    // Chunk 2 starts directly on a /parts/* route in a fresh browser session;
    // landing on /cdn-cgi/trace first keeps it on same-origin in-page fetch.
    const secondBrowser = servingBrowser(h.docs);
    const secondChunk = await runWithQueuedHost(
      streamAlliedInventoryThroughBrowser(
        {
          contract: h.options.contract,
          previousUniqueInventory: null,
          startCursor: firstChunk.result.right.cursor,
          onBatch: h.options.onBatch,
          maxPages: 4,
        },
        secondBrowser.sessions,
      ),
      { turnWaitMs: 0 },
    );
    if (Either.isLeft(secondChunk.result)) throw secondChunk.result.left;
    expect(secondChunk.result.right.pagesProcessed).toBe(4);
    expect(secondChunk.result.right.status).toBe("complete");
    expect(secondBrowser.reads[0]).toBe("navigate " + ALLIED_BROWSER_LANDING);
    expect(
      secondBrowser.reads.slice(1).every((r) => r.startsWith("fetch ")),
    ).toBe(true);
    expect(secondBrowser.events).toEqual([
      "lease",
      "create",
      "stop",
      "release",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("Allied stops starting new pages and checkpoints cleanly when remaining chunk work drops below ALLIED_PAGE_WORK_BUDGET_MS", async () => {
  const h = harness();
  let calls = 0;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        streamAlliedInventory({
          ...h.options,
          maxPages: 4,
          readPage: (url) => {
            calls += 1;
            const raw = h.docs.get(url);
            if (raw === undefined)
              return Effect.fail(AlliedResult.error("fixture", url));
            // 3 pages x 45 s = 135 s leaves 45 s < ALLIED_PAGE_WORK_BUDGET_MS (52 s),
            // so page 4 is deferred to the next chunk instead of blowing the 180 s limit.
            return Effect.sleep("45 seconds").pipe(Effect.as(raw));
          },
        }),
      );
      for (let step = 0; step < 190; step += 1) {
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(3);
  expect(calls).toBe(3);
  expect(result.errors).toEqual([]);
});
