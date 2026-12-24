import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import {
  LuckyselfserveProviderError,
  readLuckyselfservePage,
} from "./luckyselfserve-client";
import { streamLuckyselfserveInventory } from "./luckyselfserve-connector";
import { LuckyselfserveCursor } from "./luckyselfserve-cursor";
import {
  parseLuckyselfserveAjaxPage,
  type LuckyselfserveRecord,
} from "./luckyselfserve-parser";
import {
  luckyselfserveSnapshot,
  validateLuckyselfserveSnapshot,
  type LuckyselfserveCanonicalVehicle,
} from "./luckyselfserve-transform";
import {
  LUCKYSELFSERVE_MINIMUM,
  LUCKYSELFSERVE_PAGE_SIZE,
  LUCKYSELFSERVE_YARD,
  type LuckyselfserveYard,
} from "./luckyselfserve-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const immediateGate: ProviderRequestGate = (request) => request;

function loadFixture(): {
  page1: { content: string; number: number };
  pageLast: { content: string; number: number };
} {
  const raw = readFileSync(
    new URL("./luckyselfserve-test-fixtures/samples.json.gz", import.meta.url),
  );
  return JSON.parse(gunzipSync(raw).toString("utf8")) as {
    page1: { content: string; number: number };
    pageLast: { content: string; number: number };
  };
}

function makeValidVin(index: number): string {
  const translit: Record<string, number> = {
    A: 1,
    B: 2,
    C: 3,
    D: 4,
    E: 5,
    F: 6,
    G: 7,
    H: 8,
    J: 1,
    K: 2,
    L: 3,
    M: 4,
    N: 5,
    P: 7,
    R: 9,
    S: 2,
    T: 3,
    U: 4,
    V: 5,
    W: 6,
    X: 7,
    Y: 8,
    Z: 9,
  };
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  const serial = String(100_000 + index).padStart(6, "0");
  const base = `1FA6P8CF0H5${serial}`;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = base[i] ?? "0";
    const val = /\d/.test(ch) ? Number(ch) : (translit[ch] ?? 0);
    sum += val * (weights[i] ?? 0);
  }
  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);
  return base.slice(0, 8) + check + base.slice(9);
}

function makeCardHtml(record: {
  id: number;
  vin: string;
  year: string;
  make: string;
  model: string;
  dateAdded: string;
  imageUrl?: string;
  color?: string;
}): string {
  const img =
    record.imageUrl ??
    `https://ik.imagekit.io/rm8xun1iy5t/${record.vin}/${record.id}_01.jpg`;
  const colorRow = record.color
    ? `<tr class='listing_category_exterior-color'><td class='option primary'>Exterior Color: </td><td class='spec'>${record.color}</td></tr>`
    : "";
  return `<div class="col-lg-12"><div class="inventory clearfix" data-listing="${record.id}"><a class="inventory" href="https://luckyselfserve.com/listings/${record.vin.toLowerCase()}/"><img src="${img}" class="preview" width="200" height="150"><div class="listing-info-container"><table class='options-primary'><tr class='listing_category_date-added'><td class='option primary'>Date Added: </td><td class='spec'>${record.dateAdded}</td></tr><tr class='listing_category_year'><td class='option primary'>Year: </td><td class='spec'>${record.year}</td></tr><tr class='listing_category_make'><td class='option primary'>Make: </td><td class='spec'>${record.make}</td></tr><tr class='listing_category_model'><td class='option primary'>Model: </td><td class='spec'>${record.model}</td></tr><tr class='listing_category_vin-number'><td class='option primary'>VIN Number: </td><td class='spec'>${record.vin}</td></tr>${colorRow}</table></div></a></div></div>`;
}

function makeSyntheticCatalog(count: number): Map<number, string> {
  const pages = new Map<number, string>();
  const totalPages = Math.ceil(count / LUCKYSELFSERVE_PAGE_SIZE);
  for (let page = 1; page <= totalPages; page++) {
    const start = (page - 1) * LUCKYSELFSERVE_PAGE_SIZE;
    const end = Math.min(count, start + LUCKYSELFSERVE_PAGE_SIZE);
    const htmlParts: string[] = [];
    for (let i = start; i < end; i++) {
      htmlParts.push(
        makeCardHtml({
          id: 90_000 + i,
          vin: makeValidVin(i),
          year: "2017",
          make: i % 2 === 0 ? "FORD" : "Chevrolet",
          model: i % 2 === 0 ? "MUSTANG " : "EQUINOX",
          dateAdded: "12/18/2026",
          imageUrl: i === 0 ? "" : undefined,
          color: i % 3 === 0 ? "Silver" : undefined,
        }),
      );
    }
    pages.set(
      page,
      JSON.stringify({ content: htmlParts.join(""), number: count }),
    );
  }
  return pages;
}

describe("luckyselfserve parser and transform", () => {
  test("parses live page 1 and final page fixtures cleanly including missing year/model and blank preview images", () => {
    const fixture = loadFixture();
    const p1 = parseLuckyselfserveAjaxPage(JSON.stringify(fixture.page1), 1);
    expect(p1.total).toBe(fixture.page1.number);
    expect(p1.records).toHaveLength(LUCKYSELFSERVE_PAGE_SIZE);

    // Listing 100310 is a real Yamaha listing without Year or Model cells.
    expect(p1.records[0]).toMatchObject({
      id: "100310",
      vin: "JYA2WFC00WA013528",
      year: null,
      make: "YAMAHA",
      model: null,
      imageUrl: null,
      dateAdded: "10/13/2026",
      url: "https://luckyselfserve.com/listings/jya2wfc00wa013528/",
    });

    expect(p1.records[1]).toMatchObject({
      id: "27329",
      vin: "2A3BY62J5BR131524",
      year: "1981",
      make: "Chrysler",
      model: "IMPERIAL",
      dateAdded: "01/12/2024",
      url: "https://luckyselfserve.com/listings/2a3by62j5br131524/",
      imageUrl:
        "https://ik.imagekit.io/rm8xun1iy5t/2A3BY62J5BR131524/182737_01.jpg",
    });

    const lastPage = Math.ceil(
      fixture.pageLast.number / LUCKYSELFSERVE_PAGE_SIZE,
    );
    const pLast = parseLuckyselfserveAjaxPage(
      JSON.stringify(fixture.pageLast),
      lastPage,
    );
    expect(pLast.total).toBe(fixture.pageLast.number);
    expect(pLast.records).toHaveLength(
      fixture.pageLast.number - (lastPage - 1) * LUCKYSELFSERVE_PAGE_SIZE,
    );
    expect(pLast.records[0]?.vin).toBe("3GNCJKSB3JL229661");

    const snap = luckyselfserveSnapshot([...p1.records, ...pLast.records]);
    expect(snap.vehicles).toHaveLength(59);
    expect(snap.accounting.recordsRejected).toBe(1);
    expect(snap.accounting.duplicateVehicles).toBe(0);
  });

  test("parses cards whose VIN spills into options-secondary alongside color, engine, and transmission", () => {
    const html = `<div class="col-lg-12"><div class="inventory clearfix" data-listing="100889"><a class="inventory" href="https://luckyselfserve.com/listings/wmwzc5c51cwl62954/"><img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://ik.imagekit.io/rm8xun1iy5t/WMWZC5C51CWL62954/292200_01.jpg" class="lazyload preview" width="200" height="150"><div class="listing-info-container"><table class='options-primary'><tr class='listing_category_date-added'><td class='option primary'>Date Added: </td><td class='spec'>11/07/2026</td></tr><tr class='listing_category_year'><td class='option primary'>Year: </td><td class='spec'>2012</td></tr><tr class='listing_category_make'><td class='option primary'>Make: </td><td class='spec'>Mini</td></tr><tr class='listing_category_model'><td class='option primary'>Model: </td><td class='spec'>Countryma</td></tr><tr class='listing_category_transmission'><td class='option primary'>Transmission: </td><td class='spec'>Automatic</td></tr><tr class='listing_category_engine'><td class='option primary'>Engine: </td><td class='spec'>1.6L I-4</td></tr></table><table class='options-secondary'><tr class='listing_category_exterior-color'><td class='option secondary'>Exterior Color: </td><td class='spec'>White</td></tr><tr class='listing_category_vin-number'><td class='option secondary'>VIN Number: </td><td class='spec'>WMWZC5C51CWL62954</td></tr></table></div></a></div></div>`;
    const parsed = parseLuckyselfserveAjaxPage(
      JSON.stringify({ content: html, number: 1 }),
      1,
    );
    expect(parsed.records[0]).toMatchObject({
      id: "100889",
      vin: "WMWZC5C51CWL62954",
      dateAdded: "11/07/2026",
      year: "2012",
      make: "Mini",
      model: "Countryma",
      color: "White",
      engine: "1.6L I-4",
      transmission: "Automatic",
      imageUrl:
        "https://ik.imagekit.io/rm8xun1iy5t/WMWZC5C51CWL62954/292200_01.jpg",
    });

    const snap = luckyselfserveSnapshot(parsed.records);
    expect(snap.vehicles[0]).toMatchObject({
      vin: "WMWZC5C51CWL62954",
      color: "White",
      engine: "1.6L I-4",
      transmission: "Automatic",
      locationCode: LUCKYSELFSERVE_YARD.code,
      locationCity: "Grand Rapids",
      state: "Michigan",
      stateAbbr: "MI",
    });
  });

  test("rejects malformed JSON, missing envelope fields, out-of-range pages, and truncated page counts", () => {
    expect(() => parseLuckyselfserveAjaxPage("<html>oops</html>", 1)).toThrow(
      /invalid JSON/i,
    );
    expect(() =>
      parseLuckyselfserveAjaxPage(JSON.stringify({ content: "" }), 1),
    ).toThrow(/envelope/i);
    expect(() =>
      parseLuckyselfserveAjaxPage(
        JSON.stringify({ content: "<div></div>", number: 45 }),
        1,
      ),
    ).toThrow(/expected 30/i);
    expect(() =>
      parseLuckyselfserveAjaxPage(
        JSON.stringify({ content: "", number: 30 }),
        2,
      ),
    ).toThrow(/exceeds total pages/i);
  });

  test("transforms valid records, deduplicates by newest date, and rejects bad or conflicting VINs", () => {
    const vin = makeValidVin(1);
    const base: LuckyselfserveRecord = {
      id: "90001",
      url: `https://luckyselfserve.com/listings/${vin.toLowerCase()}/`,
      imageUrl: `https://ik.imagekit.io/rm8xun1iy5t/${vin}/90001_01.jpg`,
      dateAdded: "12/15/2026",
      year: "2017",
      make: "CHEVROLET",
      model: "EQUINOX ",
      vin,
      color: "White",
      engine: "2.4L I-4",
      transmission: "Automatic",
    };

    const deduped = luckyselfserveSnapshot([
      base,
      { ...base, id: "90002", dateAdded: "12/19/2026" },
    ]);
    expect(deduped.vehicles).toHaveLength(1);
    expect(deduped.vehicles[0]).toMatchObject({
      source: "luckyselfserve",
      vin,
      year: 2017,
      make: "Chevrolet",
      model: "EQUINOX",
      sourceMake: "CHEVROLET",
      sourceModel: "EQUINOX",
      availableDate: "2026-12-19",
      locationCode: LUCKYSELFSERVE_YARD.code,
      locationName: LUCKYSELFSERVE_YARD.name,
      locationCity: LUCKYSELFSERVE_YARD.city,
      state: "Michigan",
      stateAbbr: "MI",
      detailsUrl: base.url,
      imageUrl: base.imageUrl,
    });
    expect(deduped.accounting.duplicateVehicles).toBe(1);

    // Conflicting year/make/model for same VIN is rejected and recorded in observedVins.
    const conflict = luckyselfserveSnapshot([
      base,
      { ...base, model: "MALIBU" },
    ]);
    expect(conflict.vehicles).toHaveLength(0);
    expect(conflict.accounting.recordsRejected).toBe(2);
    expect(conflict.observedVins).toEqual([vin]);

    // Repeating-character / invalid check-digit VIN is rejected.
    const invalidVin = luckyselfserveSnapshot([
      { ...base, vin: "11111111111111111" },
    ]);
    expect(invalidVin.vehicles).toHaveLength(0);
    expect(invalidVin.accounting.recordsRejected).toBe(1);

    // Missing year or model is rejected cleanly.
    const incomplete = luckyselfserveSnapshot([
      { ...base, year: null, model: null },
    ]);
    expect(incomplete.vehicles).toHaveLength(0);
    expect(incomplete.accounting.recordsRejected).toBe(1);

    // Below minimum floor fails validation.
    expect(() => validateLuckyselfserveSnapshot(deduped)).toThrow(/floor/i);
  });
});

describe("luckyselfserve cursor, client, and streaming connector", () => {
  test("serializes, parses, and rejects tampered checkpoints", () => {
    const initial = LuckyselfserveCursor.initial();
    const raw = LuckyselfserveCursor.serialize(initial);
    expect(LuckyselfserveCursor.fromWire(raw)).toEqual(initial);

    const tampered = JSON.parse(raw) as Record<string, unknown>;
    tampered.nextPage = 2;
    expect(() =>
      LuckyselfserveCursor.fromWire(JSON.stringify(tampered)),
    ).toThrow(/checksum|expectedTotal/i);
  });

  test("readLuckyselfservePage sends AJAX browser headers, reads 200 payload, defers on 429/503, and rejects redirects", async () => {
    const originalFetch = globalThis.fetch;
    try {
      let seenHeaders: HeadersInit | undefined;
      let seenBody: BodyInit | null | undefined;
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        seenHeaders = init?.headers;
        seenBody = init?.body;
        return new Response('{"content":"","number":1}', {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      }) as unknown as typeof fetch;

      const ok = await Effect.runPromise(
        readLuckyselfservePage(2, immediateGate),
      );
      expect(ok).toBe('{"content":"","number":1}');
      expect(seenBody).toBe("action=filter_listing&paged=2");
      const headers = new Headers(seenHeaders);
      expect(headers.get("user-agent")).toContain("Chrome/");
      expect(headers.get("x-requested-with")).toBe("XMLHttpRequest");
      expect(headers.get("referer")).toBe(
        "https://luckyselfserve.com/inventory/",
      );

      for (const status of [429, 503]) {
        globalThis.fetch = (async () =>
          new Response("Rate limited", {
            status,
            headers: { "retry-after": "120" },
          })) as unknown as typeof fetch;

        const deferred = await Effect.runPromiseExit(
          readLuckyselfservePage(1, immediateGate),
        );
        expect(deferred._tag).toBe("Failure");
        if (deferred._tag === "Failure" && deferred.cause._tag === "Fail") {
          expect(deferred.cause.error).toBeInstanceOf(ProviderNotReadyDeferred);
        }
      }

      globalThis.fetch = (async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://luckyselfserve.com/other" },
        })) as unknown as typeof fetch;

      const redirected = await Effect.runPromiseExit(
        readLuckyselfservePage(1, immediateGate),
      );
      expect(redirected._tag).toBe("Failure");
      if (redirected._tag === "Failure" && redirected.cause._tag === "Fail") {
        expect(redirected.cause.error).toBeInstanceOf(
          LuckyselfserveProviderError,
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("streams full synthetic catalog across multiple durable chunks and emits batches on completion", async () => {
    const count = LUCKYSELFSERVE_MINIMUM + 30;
    const pages = makeSyntheticCatalog(count);
    const emitted: LuckyselfserveCanonicalVehicle[] = [];
    const emittedYards: LuckyselfserveYard[] = [];

    let cursor: unknown = LuckyselfserveCursor.initial();
    let chunks = 0;

    while (true) {
      chunks++;
      const res = await Effect.runPromise(
        streamLuckyselfserveInventory({
          startCursor: cursor,
          maxPages: 10,
          readPage: (page) => {
            const payload = pages.get(page);
            if (!payload) {
              return Effect.fail(
                new LuckyselfserveProviderError(
                  "fixture",
                  `Missing page ${page}`,
                ),
              );
            }
            return Effect.succeed(payload);
          },
          onYards: (yards) =>
            Effect.sync(() => {
              emittedYards.push(...yards);
            }),
          onBatch: (vehicles) =>
            Effect.sync(() => {
              emitted.push(...vehicles);
            }),
        }),
      );

      cursor = LuckyselfserveCursor.fromWire(
        LuckyselfserveCursor.serialize(res.cursor),
      );
      if (res.status === "complete") {
        expect(res.count).toBe(count);
        expect(res.cursor).toEqual(LuckyselfserveCursor.complete());
        expect(res.accounting.recordsProcessed).toBe(count);
        expect(res.accounting.recordsRejected).toBe(0);
        break;
      }
      expect(res.status).toBe("paused");
      expect(res.pagesProcessed).toBe(10);
      expect(emitted).toHaveLength(0);
      expect(chunks).toBeLessThan(10);
    }

    expect(chunks).toBe(
      Math.ceil(Math.ceil(count / LUCKYSELFSERVE_PAGE_SIZE) / 10),
    );
    expect(emitted).toHaveLength(count);
    expect(emitted.find((v) => v.vin === makeValidVin(0))?.imageUrl).toBeNull();
    expect(emitted.find((v) => v.vin === makeValidVin(1))?.imageUrl).toContain(
      "ik.imagekit.io",
    );
    expect(emittedYards).toEqual([{ ...LUCKYSELFSERVE_YARD }]);
  });

  test("preserves checkpoint progress when a mid-chunk request defers", async () => {
    const pages = makeSyntheticCatalog(LUCKYSELFSERVE_MINIMUM + 30);
    let calls = 0;

    const res = await Effect.runPromise(
      streamLuckyselfserveInventory({
        startCursor: LuckyselfserveCursor.initial(),
        maxPages: 5,
        readPage: (page) => {
          calls++;
          if (calls === 3) {
            return Effect.fail(
              new ProviderNotReadyDeferred({
                provider: "Lucky's Self Serve",
                detail: "HTTP 503 transient",
                cooldown: {
                  delayMs: 300_000,
                  doubling: true,
                  limitMs: 3_600_000,
                },
              }),
            );
          }
          return Effect.succeed(pages.get(page) ?? "");
        },
        onBatch: () => Effect.void,
      }),
    );

    expect(res.status).toBe("paused");
    expect(res.pagesProcessed).toBe(2);
    expect(res.cursor.phase).toBe("catalog");
    if (res.cursor.phase === "catalog") {
      expect(res.cursor.nextPage).toBe(3);
      expect(res.cursor.records).toHaveLength(60);
    }
  });

  test("propagates deferral when page 1 of a chunk defers with zero progress", async () => {
    const exit = await Effect.runPromiseExit(
      streamLuckyselfserveInventory({
        startCursor: LuckyselfserveCursor.initial(),
        maxPages: 5,
        readPage: () =>
          Effect.fail(
            new ProviderNotReadyDeferred({
              provider: "Lucky's Self Serve",
              detail: "HTTP 429",
              cooldown: {
                delayMs: 300_000,
                doubling: true,
                limitMs: 3_600_000,
              },
            }),
          ),
        onBatch: () => Effect.void,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  test("fails closed when catalog total drifts mid-crawl", async () => {
    const pages = makeSyntheticCatalog(LUCKYSELFSERVE_MINIMUM + 30);

    const exit = await Effect.runPromiseExit(
      streamLuckyselfserveInventory({
        startCursor: LuckyselfserveCursor.initial(),
        maxPages: 5,
        readPage: (page) => {
          const raw = pages.get(page) ?? "";
          if (page === 2) {
            const parsed = JSON.parse(raw) as {
              content: string;
              number: number;
            };
            return Effect.succeed(
              JSON.stringify({
                content: parsed.content,
                number: parsed.number + 1,
              }),
            );
          }
          return Effect.succeed(raw);
        },
        onBatch: () => Effect.void,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });
});
