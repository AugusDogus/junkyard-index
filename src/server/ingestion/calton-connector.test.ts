import { afterEach, expect, test } from "bun:test";
import { Effect, Either } from "effect";
import { createHash } from "node:crypto";
import { CALTON_CONTRACT } from "./calton-configuration";
import {
  streamCaltonInventory,
  streamCaltonInventoryFromProvider,
} from "./calton-connector";
import {
  CALTON_MAKES,
  CALTON_ROOT,
  CaltonContract,
  CaltonError,
  type CaltonContract as Contract,
} from "./calton-contract";
import { CaltonCursor } from "./calton-cursor";
import { caltonClass, caltonElements, caltonRegion } from "./calton-html";
import { caltonAdvance, caltonNextUrl } from "./calton-traversal";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import {
  CALTON_EMPTY_ARRIVALS_REGION,
  CALTON_EMPTY_REGION,
  CALTON_TLX_FIXTURE,
  caltonFixtureDocument,
} from "./calton-test-fixtures";
import {
  queuedHostPacing,
  runWithQueuedHost,
} from "./provider-host-test-support";
import { CALTON_MID_CRAWL_403_COOLDOWN, readCaltonPage } from "./calton-client";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";

const contract: Contract = {
  location: {
    code: "MM28",
    name: "Calton Auto Parts Recyclers",
    city: "Elkridge",
    lat: 39.185,
    lng: -76.76,
  },
  minimumUniqueInventory: 1,
};
const makeUrl = "https://caltonautoparts.com/parts/ACURA",
  modelUrl = makeUrl + "/TLX";
function menu(
  path: string,
  label: string,
  count: number,
  source: string,
  models = false,
) {
  return caltonFixtureDocument(
    `<div ${models ? 'id="menumodellist"' : 'class="iisMakesMenu"'}><a href="https://caltonautoparts.com${path}"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">${count}</span></a></div>`,
    source,
  );
}
function harness() {
  const requests: string[] = [],
    batches: string[][] = [];
  const firstCard = caltonElements(
    caltonRegion(CALTON_TLX_FIXTURE, (tag) => caltonClass(tag, "aps-la-grid")),
    "div",
    (tag) => caltonClass(tag, "aps-la-card-premium"),
  )[0];
  if (!firstCard) throw new Error("Missing saved TLX arrival card");
  const arrivals = caltonFixtureDocument(
    `<div class="aps-la-grid">${firstCard.tag}${firstCard.body}</div></div>`,
    "/",
  );
  const documents = new Map([
    [CALTON_ROOT, arrivals],
    [CALTON_MAKES, menu("/parts/ACURA", "ACURA", 8, "/parts/")],
    [makeUrl, menu("/parts/ACURA/TLX", "TLX", 8, "/parts/ACURA", true)],
    [modelUrl, CALTON_TLX_FIXTURE],
  ]);
  const options = {
    contract,
    previousUniqueInventory: null,
    readPage: (url: string) => {
      requests.push(url);
      const raw = documents.get(url);
      return raw === undefined
        ? Effect.fail(
            CaltonError.create("saved reader", "No saved document for " + url),
          )
        : Effect.succeed(raw);
    },
    onBatch: (vehicles: readonly { vin: string }[]) =>
      Effect.sync(() => {
        batches.push(vehicles.map((vehicle) => vehicle.vin));
      }),
  };
  return { options, requests, batches, documents };
}
test("Calton terminal cursor seals the exact bodies read across durable chunks", async () => {
  const { options, documents } = harness();
  const observed = new Map<string, string>();
  const capture = {
    ...options,
    maxPages: 2,
    onDocument: (url: string, document: string) => observed.set(url, document),
  };
  const first = await Effect.runPromise(streamCaltonInventory(capture));
  expect(first.status).toBe("paused");
  expect(observed.size).toBe(2);
  const wire = CaltonCursor.serialize(first.cursor, contract);
  if (!wire.ok) throw new Error(wire.error.message);
  const second = await Effect.runPromise(
    streamCaltonInventory({ ...capture, startCursor: wire.value }),
  );
  expect(second.cursor.phase).toBe("complete");
  if (second.cursor.phase !== "complete")
    throw new Error("Calton did not close the fixture");
  expect(observed).toEqual(documents);
  expect(second.cursor.ordinaryArchive?.documents).toEqual(
    [...documents].map(([url, body]) => ({
      url,
      bytes: Buffer.byteLength(body),
      sha256: createHash("sha256").update(body).digest("hex"),
    })),
  );
  expect(second.cursor.ordinaryArchive?.inventorySha256).toMatch(
    /^[a-f0-9]{64}$/,
  );
  expect(CaltonCursor.serialize(second.cursor, contract).ok).toBe(true);
});
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("Calton's own 3.5 s gate runs after its shared host lease", async () => {
  // Calton shares URG's AWS lane with other sources. A gate inside the lease
  // would idle the lane for 3.5 s after every request on top of its 3.5 s gap.
  const { documents } = harness();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const body = documents.get(url);
      if (body === undefined) throw new Error("Unexpected request " + url);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const chunk = await runWithQueuedHost(
    streamCaltonInventoryFromProvider({
      contract,
      previousUniqueInventory: null,
      maxPages: 8,
      onBatch: () => Effect.void,
    }),
    { turnWaitMs: 0 },
  );
  if (Either.isLeft(chunk.result)) throw chunk.result.left;
  expect(chunk.requests.length).toBeGreaterThan(2);
  const pacing = queuedHostPacing(chunk);
  // The request (instant here) and the 3.5 s gap, in whole test seconds.
  expect(pacing.longestLeaseMs).toBeLessThanOrEqual(4_000);
  // The host gap (3.5 s) and client gate (3.5 s) both pass before the next request.
  expect(pacing.shortestGapMs).toBeGreaterThanOrEqual(7_000);
}, 60_000);

test("a Calton refusal after a validated page returns that checkpoint, and before one defers the chunk", async () => {
  // Dec 1: the URG AWS lane answered 503 for hours; the chunk keeps the pages
  // it validated and the source waits out the shared-lane cooldown.
  const { documents } = harness();
  let requests = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = documents.get(url);
      if (requests++ > 0 || body === undefined)
        return new Response("unavailable", { status: 503 });
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
    { preconnect: originalFetch.preconnect },
  );
  const read = () =>
    runWithQueuedHost(
      streamCaltonInventoryFromProvider({
        contract,
        previousUniqueInventory: null,
        maxPages: 8,
        onBatch: () => Effect.void,
      }),
      { turnWaitMs: 0 },
    );
  const advanced = await read();
  if (Either.isLeft(advanced.result)) throw advanced.result.left;
  expect(advanced.result.right.pagesProcessed).toBe(1);
  expect(advanced.result.right.status).toBe("paused");
  expect(requests).toBe(2);
  const deferred = await read();
  expect(Either.isLeft(deferred.result)).toBe(true);
  if (Either.isRight(deferred.result)) return;
  expect(ProviderChunkClock.deferralOf(deferred.result.left)).toBeInstanceOf(
    ProviderRefusedDeferred,
  );
}, 60_000);

test("Calton contract requires an explicit qualified minimum and valid location", () => {
  expect(CaltonContract.parse(contract).ok).toBe(true);
  expect(CaltonContract.parse({ location: contract.location }).ok).toBe(false);
  expect(
    CaltonContract.parse({
      ...contract,
      location: { ...contract.location, lat: 200 },
    }).ok,
  ).toBe(false);
  expect(
    CaltonCursor.initial({
      ...contract,
      location: { ...contract.location, lat: 200 },
    }).ok,
  ).toBe(false);
});
test("invalid chunk and previous-inventory budgets fail before reading", async () => {
  for (const invalid of [
    { maxPages: 0 },
    { maxPages: 9 },
    { maxPages: Number.NaN },
    { previousUniqueInventory: -1 },
  ]) {
    const run = harness();
    const result = await Effect.runPromise(
      Effect.either(streamCaltonInventory({ ...run.options, ...invalid })),
    );
    expect(result._tag).toBe("Left");
    expect(run.requests).toEqual([]);
    expect(run.batches).toEqual([]);
  }
});
test("Calton serializes and resumes the exact graph, emitting only after terminal validation", async () => {
  const run = harness();
  const first = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 3 }),
  );
  expect(first.status).toBe("paused");
  expect(first.cursor.phase).toBe("models");
  expect(first.count).toBe(0);
  expect(run.batches).toEqual([]);
  const wire = CaltonCursor.serialize(first.cursor, contract);
  if (!wire.ok) throw new Error(wire.error.message);
  const last = await Effect.runPromise(
    streamCaltonInventory({
      ...run.options,
      startCursor: wire.value,
      maxPages: 1,
    }),
  );
  expect(last.status).toBe("complete");
  expect(last.cursor.phase).toBe("complete");
  expect(last.count).toBe(8);
  expect(run.batches).toHaveLength(1);
  expect(run.requests).toEqual([CALTON_ROOT, CALTON_MAKES, makeUrl, modelUrl]);
  const again = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, startCursor: last.cursor }),
  );
  expect(again.pagesProcessed).toBe(0);
  expect(run.batches).toHaveLength(1);
});
test("a native empty arrivals widget still completes and checkpoints the model census", async () => {
  const run = harness();
  run.documents.set(
    CALTON_ROOT,
    caltonFixtureDocument(CALTON_EMPTY_ARRIVALS_REGION, "/"),
  );
  const first = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 1 }),
  );
  expect(first.cursor.phase).toBe("directory");
  if (first.cursor.phase !== "directory")
    throw new Error("Expected arrivals checkpoint");
  expect(first.cursor.arrivals).toMatchObject({
    records: [],
    nativeEmptyResult: "No vehicles found.",
  });
  const wire = CaltonCursor.serialize(first.cursor, contract);
  if (!wire.ok) throw new Error(wire.error.message);
  const last = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, startCursor: wire.value }),
  );
  expect(last.status).toBe("complete");
  expect(last.count).toBe(8);
  expect(run.batches).toHaveLength(1);
});
test("changed contracts, parents and serialized evidence cannot resume", async () => {
  const run = harness();
  const paused = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 3 }),
  );
  expect(
    CaltonCursor.parse(paused.cursor, {
      ...contract,
      location: { ...contract.location, code: "OTHER" },
    }).ok,
  ).toBe(false);
  expect(
    CaltonCursor.parse({ ...paused.cursor, source: "foreign" }, contract).ok,
  ).toBe(false);
  if (paused.cursor.phase !== "models")
    throw new Error("Expected model prefix");
  const menus = paused.cursor.menus.map((menu) => ({
    ...menu,
    make: { ...menu.make, label: "CHANGED" },
  }));
  expect(
    CaltonCursor.checkpoint({ ...paused.cursor, menus }, contract).ok,
  ).toBe(false);
  expect(CaltonCursor.fromWire("{", contract).ok).toBe(false);
});
test("checkpoints reject altered accounting, impossible ready prefixes and moved record evidence", async () => {
  const run = harness();
  const prefix = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 3 }),
  );
  if (prefix.cursor.phase !== "models")
    throw new Error("Expected model prefix");
  expect(
    CaltonCursor.checkpoint(
      { ...prefix.cursor, requests: prefix.cursor.requests + 1 },
      contract,
    ).ok,
  ).toBe(false);
  expect(
    CaltonCursor.checkpoint(
      { ...prefix.cursor, bytes: prefix.cursor.bytes + 1 },
      contract,
    ).ok,
  ).toBe(false);
  expect(
    CaltonCursor.checkpoint({ ...prefix.cursor, phase: "ready" }, contract).ok,
  ).toBe(false);
  const advanced = caltonAdvance(prefix.cursor, CALTON_TLX_FIXTURE, contract);
  if (!advanced.ok) throw new Error(advanced.error.message);
  const ready = advanced.value;
  if (ready.phase !== "ready") throw new Error("Expected complete saved graph");
  expect(CaltonCursor.parse(ready, contract).ok).toBe(true);
  expect(
    CaltonCursor.parse({ ...ready, bytes: ready.bytes + 1 }, contract).ok,
  ).toBe(false);
  for (const mutation of [
    "source",
    "parent",
    "ordinal",
    "count",
    "empty",
  ] as const) {
    const pages = ready.pages.map((page) => ({
      ...page,
      records: page.records.map((record) => ({
        ...record,
        ...(mutation === "source" ? { sourceUrl: CALTON_ROOT } : {}),
        ...(mutation === "parent"
          ? { context: { kind: "arrivals" as const, sourceUrl: CALTON_ROOT } }
          : {}),
        ...(mutation === "ordinal" ? { ordinal: record.ordinal + 1 } : {}),
      })),
      ...(mutation === "count"
        ? {
            countCheck: {
              kind: "matches" as const,
              advertised: 9,
              observed: 8,
            },
          }
        : {}),
      ...(mutation === "empty"
        ? {
            nativeEmptyResult:
              "No Results.. Try Browsing Our Parts Or Search Again",
          }
        : {}),
    }));
    expect(CaltonCursor.checkpoint({ ...ready, pages }, contract).ok).toBe(
      false,
    );
  }
  expect(run.batches).toEqual([]);
});
/** A second ACURA model of `stocks.length` donors, so a one-card native empty
 * model stays inside the badge coverage floor as it does at live scale (one
 * of 12,857 cards). */
function donorCard(url: string, model: string, stock: string, vin: number) {
  return `<div id="${stock}" class="aps-la-card-premium"><a href="${url}/${stock}/2015" class="aps-la-card-link-premium"><div class="aps-la-content-premium aps-la-car-details"><h3 class="aps-la-title-premium">ACURA ${model}</h3><p class="aps-la-subtitle-premium aps-la-subtitle-premium--vin">VIN: 19UUB1F3${String(vin).padStart(9, "0")}</p><div class="aps-la-right-val-premium"><span class="aps-la-field-label">Year</span> 2015</div><div class="aps-la-stat-premium"><div class="aps-la-stat-label">Stock</div><div class="aps-la-stat-value">${stock}</div></div></div></a></div>`;
}
function filler(run: ReturnType<typeof harness>, stocks: readonly string[]) {
  const path = "/parts/ACURA/FILLER";
  const url = "https://caltonautoparts.com" + path;
  const cards = stocks.map((stock, index) =>
    donorCard(url, "FILLER", stock, index),
  );
  run.documents.set(
    makeUrl,
    menu("/parts/ACURA/TLX", "TLX", 8, "/parts/ACURA", true).replace(
      "</a></div>",
      `</a><a href="${url}"><span class="aps-make-link__label">FILLER</span><span class="aps-make-link__count">${stocks.length}</span></a></div>`,
    ),
  );
  run.documents.set(
    url,
    caltonFixtureDocument(
      `<div id="iiscont"><div class="aps-la-grid">${cards.join("")}</div></div>`,
      path,
    ),
  );
}
test("the published dot-ending explicit empty model remains a required observation", async () => {
  const run = harness();
  const emptyMakeUrl = "https://caltonautoparts.com/parts/CHEVROLET";
  const emptyPath = "/parts/CHEVROLET/CHEVROLET_PASS.";
  const emptyUrl = "https://caltonautoparts.com" + emptyPath;
  const donors = Array.from({ length: 12 }, (_, i) => "F" + i);
  filler(run, donors);
  run.documents.set(
    CALTON_MAKES,
    menu("/parts/ACURA", "ACURA", 8, "/parts/").replace(
      "</a></div>",
      '</a><a href="https://caltonautoparts.com/parts/CHEVROLET"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">1</span></a></div>',
    ),
  );
  run.documents.set(
    emptyMakeUrl,
    menu(emptyPath, "CHEVROLET PASS. 1", 1, "/parts/CHEVROLET", true),
  );
  run.documents.set(
    emptyUrl,
    caltonFixtureDocument(CALTON_EMPTY_REGION, emptyPath),
  );
  const prefix = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 6 }),
  );
  expect(prefix.status).toBe("paused");
  expect(run.batches).toEqual([]);
  expect(caltonNextUrl(prefix.cursor)).toEqual({ ok: true, value: emptyUrl });
  const ready = caltonAdvance(
    prefix.cursor,
    caltonFixtureDocument(CALTON_EMPTY_REGION, emptyPath),
    contract,
  );
  if (!ready.ok) throw new Error(ready.error.message);
  if (ready.value.phase !== "ready") throw new Error("Expected ready graph");
  expect(ready.value.pages[2]).toMatchObject({
    sourceUrl: emptyUrl,
    records: [],
    nativeEmptyResult: "No Results.. Try Browsing Our Parts Or Search Again",
    countCheck: { kind: "mismatch", advertised: 1, observed: 0 },
  });
  const complete = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, startCursor: prefix.cursor }),
  );
  expect(complete.status).toBe("complete");
  expect(complete.count).toBe(8 + donors.length);
  expect(run.requests.at(-1)).toBe(emptyUrl);
  expect(run.batches).toHaveLength(1);
});
test("unread controls, missing documents and failed source validation never emit", async () => {
  for (const variant of [
    "continuation",
    "outside-continuation",
    "outside-menu-continuation",
    "missing",
    "foreign",
    "minimum",
  ] as const) {
    const run = harness();
    if (variant === "continuation")
      run.documents.set(
        modelUrl,
        CALTON_TLX_FIXTURE.replace(
          '<div class="aps-la-grid">',
          '<a rel="next" href="?page=2">Next</a><div class="aps-la-grid">',
        ),
      );
    if (variant === "missing") run.documents.delete(modelUrl);
    if (variant === "outside-continuation")
      run.documents.set(
        modelUrl,
        CALTON_TLX_FIXTURE.replace(
          "<footer>",
          '<a rel="next" href="?page=2">Next</a><footer>',
        ),
      );
    if (variant === "outside-menu-continuation")
      run.documents.set(
        makeUrl,
        menu("/parts/ACURA/TLX", "TLX", 8, "/parts/ACURA", true).replace(
          "<footer>",
          '<a rel="next" href="?page=2">Next</a><footer>',
        ),
      );
    if (variant === "foreign")
      run.documents.set(
        modelUrl,
        CALTON_TLX_FIXTURE.replace("'MM28'", "'OTHER'"),
      );
    const result = await Effect.runPromise(
      Effect.either(
        streamCaltonInventory({
          ...run.options,
          contract:
            variant === "minimum"
              ? { ...contract, minimumUniqueInventory: 100 }
              : contract,
        }),
      ),
    );
    expect(result._tag).toBe("Left");
    expect(run.batches).toEqual([]);
  }
});
test("native count differences are diagnostic and a failed batch cannot mark complete", async () => {
  // Rows one above the badge, as on 22 live models, stay diagnostic.
  const run = harness();
  run.documents.set(
    makeUrl,
    menu("/parts/ACURA/TLX", "TLX", 7, "/parts/ACURA", true),
  );
  const result = await Effect.runPromise(
    streamCaltonInventory({ ...run.options, maxPages: 4 }),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(8);
  // One card short of nine is 89% of the badges, below the coverage floor.
  const short = harness();
  short.documents.set(
    makeUrl,
    menu("/parts/ACURA/TLX", "TLX", 9, "/parts/ACURA", true),
  );
  const shortfall = await Effect.runPromise(
    Effect.either(streamCaltonInventory({ ...short.options, maxPages: 4 })),
  );
  if (shortfall._tag !== "Left") throw new Error("Expected a coverage failure");
  expect(shortfall.left.message).toContain(
    "8 of 9 cards promised by today's model counts",
  );
  expect(short.batches).toEqual([]);
  const failed = harness();
  const prefix = await Effect.runPromise(
    streamCaltonInventory({ ...failed.options, maxPages: 3 }),
  );
  const error = await Effect.runPromise(
    Effect.either(
      streamCaltonInventory({
        ...failed.options,
        startCursor: prefix.cursor,
        onBatch: () => Effect.fail("batch failed"),
      }),
    ),
  );
  expect(error._tag).toBe("Left");
  expect(prefix.cursor.phase).toBe("models");
  expect(failed.batches).toEqual([]);
});
test("a complete cold Calton crawl serializes a terminal census cursor and a mid-crawl cursor is not terminal", async () => {
  // The durable cursor binds the production contract, so the saved graph needs
  // its qualified minimum: TLX plus three models of 1,400 donors, each page
  // under the native body limit.
  const run = harness();
  const models = ["CENSUS0", "CENSUS1", "CENSUS2"];
  const perModel = 1_400;
  run.documents.set(
    makeUrl,
    menu("/parts/ACURA/TLX", "TLX", 8, "/parts/ACURA", true).replace(
      "</a></div>",
      `</a>${models
        .map(
          (model) =>
            `<a href="${makeUrl}/${model}"><span class="aps-make-link__label">${model}</span><span class="aps-make-link__count">${perModel}</span></a>`,
        )
        .join("")}</div>`,
    ),
  );
  models.forEach((model, modelIndex) => {
    const path = "/parts/ACURA/" + model;
    const cards = Array.from({ length: perModel }, (_, index) => {
      const donor = modelIndex * perModel + index;
      return donorCard(makeUrl + "/" + model, model, "C" + donor, donor);
    });
    run.documents.set(
      makeUrl + "/" + model,
      caltonFixtureDocument(
        `<div id="iiscont"><div class="aps-la-grid">${cards.join("")}</div></div>`,
        path,
      ),
    );
  });
  const options = { ...run.options, contract: CALTON_CONTRACT, maxPages: 3 };
  let wire: string | undefined;
  let midWire: string | undefined;
  for (let chunk = 0; chunk < 10; chunk++) {
    const result = await Effect.runPromise(
      streamCaltonInventory({ ...options, startCursor: wire }),
    );
    wire = serializeDurableSourceCursor(result.cursor);
    if (result.status === "complete") break;
    midWire ??= wire;
  }
  if (wire === undefined || midWire === undefined)
    throw new Error("Expected a chunked crawl");
  expect(run.batches).toHaveLength(1);
  expect(run.batches[0]?.length).toBe(8 + models.length * perModel);
  const terminal = parseDurableSourceCursor("calton", wire);
  expect(serializeDurableSourceCursor(terminal)).toBe(wire);
  if (terminal.phase !== "complete" || terminal.census === undefined)
    throw new Error("Expected a terminal census cursor");
  expect(terminal.census.models).toHaveLength(1 + models.length);
  expect(isDurableSourceCursorTerminal("calton", wire)).toBe(true);
  const mid = parseDurableSourceCursor("calton", midWire);
  expect(serializeDurableSourceCursor(mid)).toBe(midWire);
  expect(mid.phase).toBe("models");
  expect(isDurableSourceCursorTerminal("calton", midWire)).toBe(false);
}, 30_000);

test("Calton defers mid-crawl HTTP 403 with bounded cooldown and preserves in-chunk checkpoints while keeping cold-start 403 fail-closed", async () => {
  const run = harness();
  const blockedHeaders = {
    server: "nginx/1.28.3 (Ubuntu)",
    "wpo-cache-status": "not cached",
    "x-urg-storage": "LOCAL-GP3",
  };

  // 1. Cold-start HTTP 403 on arrivals (phase === "arrivals") fails closed with CaltonError.
  let coldCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      coldCalls += 1;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const coldStart = await Effect.runPromise(
    Effect.either(
      streamCaltonInventory({
        ...run.options,
        readPage: readCaltonPage,
        maxPages: 4,
      }),
    ),
  );
  expect(coldCalls).toBe(1);
  expect(Either.isLeft(coldStart)).toBe(true);
  if (Either.isLeft(coldStart)) {
    expect(coldStart.left).not.toBeInstanceOf(ProviderNotReadyDeferred);
    expect(coldStart.left.message).toContain("received HTTP 403");
    expect(coldStart.left.message).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(coldStart.left.message).toContain("x-urg-storage=LOCAL-GP3");
  }

  // 2. Mid-crawl HTTP 403 after advancing within a chunk preserves in-chunk progress
  // as paused and records a PausedChunkWait cooldown.
  let midChunkCalls = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const target =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      midChunkCalls += 1;
      if (target === CALTON_MAKES)
        return new Response("<h1>403 Forbidden</h1>", {
          status: 403,
          headers: blockedHeaders,
        });
      const body = run.documents.get(target);
      if (body === undefined)
        throw new Error("Unexpected fixture request " + target);
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { result: partial, wait } = await PausedChunkWait.around(() =>
    Effect.runPromise(
      PausedChunkWait.bind(
        streamCaltonInventory({
          ...run.options,
          readPage: readCaltonPage,
          maxPages: 4,
        }),
      ),
    ),
  );
  expect(midChunkCalls).toBe(2);
  expect(partial.status).toBe("paused");
  expect(partial.pagesProcessed).toBe(1);
  expect(partial.cursor.phase).toBe("directory");
  expect(wait).not.toBeNull();
  expect(wait?.cooldown).toEqual({
    ...CALTON_MID_CRAWL_403_COOLDOWN,
    retryAfterMs: 0,
  });
  expect(wait?.message).toContain("server=nginx/1.28.3 (Ubuntu)");
  expect(wait?.message).toContain("wpo-cache-status=not cached");

  // 3. Mid-crawl HTTP 403 on the first page of a resumed chunk propagates
  // ProviderNotReadyDeferred with the 10-minute cooldown (no in-place retries).
  let resumedCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      resumedCalls += 1;
      return new Response("<h1>403 Forbidden</h1>", {
        status: 403,
        headers: blockedHeaders,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const firstPageDeferred = await Effect.runPromise(
    Effect.either(
      streamCaltonInventory({
        ...run.options,
        startCursor: partial.cursor,
        readPage: readCaltonPage,
        maxPages: 4,
      }),
    ),
  );
  expect(resumedCalls).toBe(1);
  expect(Either.isLeft(firstPageDeferred)).toBe(true);
  if (Either.isLeft(firstPageDeferred)) {
    expect(firstPageDeferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(
      ProviderChunkClock.cooldownOf(
        firstPageDeferred.left as ProviderNotReadyDeferred,
      ),
    ).toEqual({ ...CALTON_MID_CRAWL_403_COOLDOWN, retryAfterMs: 0 });
    expect(firstPageDeferred.left.message).toContain("x-urg-storage=LOCAL-GP3");
    expect(firstPageDeferred.left.message).toContain("403 Forbidden");
  }
});

test("Calton resumes yesterday's unfinished models checkpoint cleanly across 00:00Z without resetting cursor.day", async () => {
  const run = harness();
  const yesterdayMs = Date.parse("2026-12-24T23:50:00Z");
  const todayMs = Date.parse("2026-12-25T04:05:00Z");

  // Crawl into the models phase on 2026-12-24 before midnight.
  let cursor: unknown = undefined;
  let startedDay: number | null = null;
  for (let pass = 0; pass < 10; pass += 1) {
    const chunk = await Effect.runPromise(
      streamCaltonInventory({
        ...run.options,
        startCursor: cursor,
        now: () => yesterdayMs,
        maxPages: 1,
      }),
    );
    cursor = chunk.cursor;
    if (chunk.cursor.phase === "models") {
      startedDay = chunk.cursor.day;
      break;
    }
  }
  expect(startedDay).not.toBeNull();

  // Resume on 2026-12-25 after 00:00Z until terminal completion.
  let finalStatus: "paused" | "complete" = "paused";
  let terminalCursor: unknown = cursor;
  for (let pass = 0; pass < 30; pass += 1) {
    const chunk = await Effect.runPromise(
      streamCaltonInventory({
        ...run.options,
        startCursor: terminalCursor,
        now: () => todayMs,
        maxPages: 4,
      }),
    );
    terminalCursor = chunk.cursor;
    finalStatus = chunk.status;
    if (chunk.cursor.phase === "models" || chunk.cursor.phase === "ready") {
      expect(chunk.cursor.day).toBe(startedDay);
    }
    if (finalStatus === "complete") break;
  }

  expect(finalStatus).toBe("complete");
  expect(run.batches.flat().length).toBeGreaterThan(0);
});
