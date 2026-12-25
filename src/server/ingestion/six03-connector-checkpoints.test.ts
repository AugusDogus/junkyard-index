import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { streamSix03InventoryWithRequestGate } from "./six03-connector";
import {
  closingState,
  documents,
  gate,
  original,
  serve,
} from "./six03-connector-test-support";
import { Six03Cursor } from "./six03-cursor";
import { SIX03_CATALOG, SIX03_CONTACT } from "./six03-yard-metadata";

afterEach(() => {
  globalThis.fetch = original;
});

test("603 refuses invalid page budgets and checkpoint versions before issuing HTTP", async () => {
  const requests = serve();
  for (const maxPages of [0, 9, -1, 1.5, Number.NaN]) {
    await expect(
      Effect.runPromise(
        streamSix03InventoryWithRequestGate(
          { maxPages, onBatch: () => Effect.void },
          gate,
        ),
      ),
    ).rejects.toThrow("1-8");
  }
  expect(() =>
    Six03Cursor.parse(JSON.stringify({ ...Six03Cursor.initial, version: 2 })),
  ).toThrow();
  expect(requests).toHaveLength(0);
});

test("603 pauses after exactly eight native GETs without publishing rows or rejected VIN presence", async () => {
  const requests = serve();
  let batches = 0;
  const result = await Effect.runPromise(
    streamSix03InventoryWithRequestGate(
      {
        maxPages: 8,
        onBatch: () =>
          Effect.sync(() => {
            batches++;
          }),
      },
      gate,
    ),
  );
  expect(requests).toHaveLength(8);
  expect(result.status).toBe("paused");
  expect(result.count).toBe(0);
  expect(result.observedVins).toEqual([]);
  expect(batches).toBe(0);
  expect(result.cursor.phase).toBe("details");
});

test("603 changed closing contact, roster or donor evidence stops before any callbacks", async () => {
  const seed = closingState();
  const mutations: [number, (url: string, html: string) => string][] = [
    [0, (_url, html) => html.replaceAll("233 Main St", "5 Westville Road")],
    [1, (_url, html) => html.replace('data-year="2000"', 'data-year="2001"')],
    [
      2,
      (_url, html) =>
        html.replaceAll(
          "2005 Infiniti Infiniti FX",
          "2005 Infiniti Infiniti QX",
        ),
    ],
  ];
  for (const [closing, transform] of mutations) {
    const requests = serve(transform);
    let callbacks = 0;
    const cursor = Six03Cursor.checkpoint({
      ...seed,
      closing,
      requests: seed.requests + closing,
    });
    await expect(
      Effect.runPromise(
        streamSix03InventoryWithRequestGate(
          {
            startCursor: cursor,
            maxPages: 1,
            onBatch: () =>
              Effect.sync(() => {
                callbacks++;
              }),
            onYards: () =>
              Effect.sync(() => {
                callbacks++;
              }),
          },
          gate,
        ),
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(callbacks).toBe(0);
    expect(Six03Cursor.parse(Six03Cursor.serialize(cursor))).toEqual(cursor);
  }
}, 30_000);

test("603 a completed checkpoint performs no requests or repeated emission", async () => {
  const requests = serve();
  let callbacks = 0;
  const result = await Effect.runPromise(
    streamSix03InventoryWithRequestGate(
      {
        startCursor: { source: "six03", version: 1, phase: "complete" },
        onBatch: () =>
          Effect.sync(() => {
            callbacks++;
          }),
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(result.pagesProcessed).toBe(0);
  expect(result.count).toBe(0);
  expect(callbacks).toBe(0);
  expect(requests).toHaveLength(0);
});

test("603 retries a single transient donor timeout once in-chunk and completes the chunk", async () => {
  const attemptsByUrl = new Map<string, number>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const attempt = (attemptsByUrl.get(url) ?? 0) + 1;
      attemptsByUrl.set(url, attempt);
      if (url === SIX03_CATALOG && attempt === 1) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  const result = await Effect.runPromise(
    streamSix03InventoryWithRequestGate(
      { maxPages: 3, retryDelayMs: 0, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(3);
  expect(result.cursor.phase).toBe("details");
  expect(attemptsByUrl.get(SIX03_CATALOG)).toBe(2);
});

test("603 preserves validated mid-chunk checkpoint when a transient timeout persists after retry", async () => {
  let catalogAttempts = 0;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === SIX03_CATALOG) {
        catalogAttempts++;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
    { preconnect: original.preconnect },
  );
  const result = await Effect.runPromise(
    streamSix03InventoryWithRequestGate(
      { maxPages: 4, retryDelayMs: 0, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(1);
  expect(result.cursor.phase).toBe("catalog");
  expect(catalogAttempts).toBe(2);
});

test("603 defers with ProviderNotReadyDeferred when page 0 persistently times out so prior checkpoints are not cleared", async () => {
  let contactAttempts = 0;
  globalThis.fetch = Object.assign(
    async () => {
      contactAttempts++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    { preconnect: original.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.either(
      streamSix03InventoryWithRequestGate(
        { maxPages: 4, retryDelayMs: 0, onBatch: () => Effect.void },
        gate,
      ),
    ),
  );
  expect(result._tag).toBe("Left");
  if (result._tag === "Left") {
    expect(result.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(result.left.message).toContain(SIX03_CONTACT);
    expect(result.left.message).toContain("timed out");
  }
  expect(contactAttempts).toBe(2);
});
