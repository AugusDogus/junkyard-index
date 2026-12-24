import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { WellerProviderError } from "./weller-client";
import { streamWellerInventory } from "./weller-connector";
import { WellerCursor } from "./weller-cursor";
import { parseWellerAjaxPage, type WellerRecord } from "./weller-parser";
import {
  validateWellerSnapshot,
  wellerSnapshot,
  type WellerCanonicalVehicle,
} from "./weller-transform";
import {
  WELLER_MINIMUM,
  WELLER_PAGE_SIZE,
  WELLER_YARD,
  type WellerYard,
} from "./weller-yard-metadata";

function loadFixture(): {
  page1: { content: string; number: number };
  pageLast: { content: string; number: number };
} {
  const raw = readFileSync(
    new URL("./weller-test-fixtures/samples.json.gz", import.meta.url),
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
}): string {
  const img =
    record.imageUrl ??
    `https://ik.imagekit.io/rm8xun1iy5t/${record.vin}/${record.id}_01.jpg`;
  return `<div class="col-lg-12"><div class="inventory clearfix" data-listing="${record.id}"><a class="inventory" href="https://www.wellerselfserve.com/listings/${record.vin.toLowerCase()}/"><img src="${img}" class="preview" width="200" height="150"><div class="listing-info-container"><table class='options-primary'><tr class='listing_category_date-added'><td class='option primary'>Date Added: </td><td class='spec'>${record.dateAdded}</td></tr><tr class='listing_category_year'><td class='option primary'>Year: </td><td class='spec'>${record.year}</td></tr><tr class='listing_category_make'><td class='option primary'>Make: </td><td class='spec'>${record.make}</td></tr><tr class='listing_category_model'><td class='option primary'>Model: </td><td class='spec'>${record.model}</td></tr><tr class='listing_category_vin-number'><td class='option primary'>VIN Number: </td><td class='spec'>${record.vin}</td></tr></table></div></a></div></div>`;
}

function makeSyntheticCatalog(count: number): Map<number, string> {
  const pages = new Map<number, string>();
  const totalPages = Math.ceil(count / WELLER_PAGE_SIZE);
  for (let page = 1; page <= totalPages; page++) {
    const start = (page - 1) * WELLER_PAGE_SIZE;
    const end = Math.min(count, start + WELLER_PAGE_SIZE);
    const htmlParts: string[] = [];
    for (let i = start; i < end; i++) {
      htmlParts.push(
        makeCardHtml({
          id: 20_000 + i,
          vin: makeValidVin(i),
          year: "2017",
          make: i % 2 === 0 ? "FORD" : "Chevrolet",
          model: i % 2 === 0 ? "MUSTANG " : "EQUINOX",
          dateAdded: "12/18/2026",
          imageUrl: i === 0 ? "" : undefined,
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

describe("weller parser and transform", () => {
  test("parses live page 1 and final page fixtures cleanly including blank preview image", () => {
    const fixture = loadFixture();
    const p1 = parseWellerAjaxPage(JSON.stringify(fixture.page1), 1);
    expect(p1.total).toBe(fixture.page1.number);
    expect(p1.records).toHaveLength(10);
    expect(p1.records[0]).toMatchObject({
      id: "21844",
      vin: "3GNAXKEV9NS177198",
      year: "2022",
      make: "CHEVROLET",
      model: "EQUINOX",
      dateAdded: "11/14/2026",
      url: "https://www.wellerselfserve.com/listings/3gnaxkev9ns177198/",
    });
    expect(p1.records[0]?.imageUrl).toBe(
      "https://ik.imagekit.io/rm8xun1iy5t/3GNAXKEV9NS177198/298565_01.jpg",
    );
    // Live fixture page 1 includes listing 22089 with empty preview image src="".
    const noPhoto = p1.records.find((r) => r.id === "22089");
    expect(noPhoto).toBeDefined();
    expect(noPhoto?.imageUrl).toBeNull();

    const lastPage = Math.ceil(fixture.pageLast.number / WELLER_PAGE_SIZE);
    const pLast = parseWellerAjaxPage(
      JSON.stringify(fixture.pageLast),
      lastPage,
    );
    expect(pLast.total).toBe(fixture.pageLast.number);
    expect(pLast.records).toHaveLength(
      fixture.pageLast.number - (lastPage - 1) * WELLER_PAGE_SIZE,
    );
    expect(pLast.records[0]?.vin).toBe("1G1AJ08C5DY233663");
  });

  test("parses cards whose VIN spills into options-secondary alongside color, engine, and transmission", () => {
    const html = `<div class="col-lg-12"><div class="inventory clearfix" data-listing="22463"><a class="inventory" href="https://www.wellerselfserve.com/listings/2c4rdgeg5hr596704/"><img src="https://ik.imagekit.io/rm8xun1iy5t/2C4RDGEG5HR596704/301502_01.jpg" class="preview" width="200" height="150"><div class="listing-info-container"><table class='options-primary'><tr class='listing_category_date-added'><td class='option primary'>Date Added: </td><td class='spec'>12/19/2026</td></tr><tr class='listing_category_year'><td class='option primary'>Year: </td><td class='spec'>2017</td></tr><tr class='listing_category_make'><td class='option primary'>Make: </td><td class='spec'>Dodge</td></tr><tr class='listing_category_model'><td class='option primary'>Model: </td><td class='spec'>CARAVAN </td></tr><tr class='listing_category_transmission'><td class='option primary'>Transmission: </td><td class='spec'>Automatic</td></tr><tr class='listing_category_engine'><td class='option primary'>Engine: </td><td class='spec'>3.6L V-6 DOHC, VVT, regular ,</td></tr></table><table class='options-secondary'><tr class='listing_category_exterior-color'><td class='option secondary'>Exterior Color: </td><td class='spec'>White</td></tr><tr class='listing_category_vin-number'><td class='option secondary'>VIN Number: </td><td class='spec'>2C4RDGEG5HR596704</td></tr></table></div></a></div></div>`;
    const parsed = parseWellerAjaxPage(
      JSON.stringify({ content: html, number: 1 }),
      1,
    );
    expect(parsed.records[0]).toMatchObject({
      id: "22463",
      vin: "2C4RDGEG5HR596704",
      dateAdded: "12/19/2026",
      year: "2017",
      make: "Dodge",
      model: "CARAVAN",
      color: "White",
      engine: "3.6L V-6 DOHC, VVT, regular ,",
      transmission: "Automatic",
    });
    const snap = wellerSnapshot(parsed.records);
    expect(snap.vehicles[0]).toMatchObject({
      vin: "2C4RDGEG5HR596704",
      color: "White",
      engine: "3.6L V-6 DOHC, VVT, regular ,",
      transmission: "Automatic",
    });
  });

  test("rejects malformed JSON, missing envelope fields, and truncated page counts", () => {
    expect(() => parseWellerAjaxPage("<html>oops</html>", 1)).toThrow(
      /invalid JSON/i,
    );
    expect(() =>
      parseWellerAjaxPage(JSON.stringify({ content: "" }), 1),
    ).toThrow(/envelope/i);
    expect(() =>
      parseWellerAjaxPage(
        JSON.stringify({ content: "<div></div>", number: 25 }),
        1,
      ),
    ).toThrow(/expected 10/i);
  });

  test("transforms valid records, deduplicates by newest date, and rejects bad/conflicting VINs", () => {
    const vin = makeValidVin(1);
    const base: WellerRecord = {
      id: "20001",
      url: `https://www.wellerselfserve.com/listings/${vin.toLowerCase()}/`,
      imageUrl: `https://ik.imagekit.io/rm8xun1iy5t/${vin}/20001_01.jpg`,
      dateAdded: "12/15/2026",
      year: "2017",
      make: "CHEVROLET",
      model: "EQUINOX ",
      vin,
      color: "White",
      engine: "2.4L I-4",
      transmission: "Automatic",
    };

    const deduped = wellerSnapshot([
      base,
      { ...base, id: "20002", dateAdded: "12/19/2026" },
    ]);
    expect(deduped.vehicles).toHaveLength(1);
    expect(deduped.vehicles[0]).toMatchObject({
      source: "weller",
      vin,
      year: 2017,
      make: "Chevrolet",
      model: "EQUINOX",
      availableDate: "2026-12-19",
      locationCode: WELLER_YARD.code,
      locationName: WELLER_YARD.name,
      state: "Michigan",
      stateAbbr: "MI",
      detailsUrl: base.url,
      imageUrl: base.imageUrl,
    });
    expect(deduped.accounting.duplicateVehicles).toBe(1);

    // Conflicting year/make/model for same VIN is rejected and recorded in observedVins.
    const conflict = wellerSnapshot([base, { ...base, model: "MALIBU" }]);
    expect(conflict.vehicles).toHaveLength(0);
    expect(conflict.accounting.recordsRejected).toBe(2);
    expect(conflict.observedVins).toEqual([vin]);

    // Repeating-character / invalid check-digit VIN is rejected.
    const invalidVin = wellerSnapshot([{ ...base, vin: "11111111111111111" }]);
    expect(invalidVin.vehicles).toHaveLength(0);
    expect(invalidVin.accounting.recordsRejected).toBe(1);

    // Below minimum floor fails validation.
    expect(() => validateWellerSnapshot(deduped)).toThrow(/floor/i);
  });
});

describe("weller cursor and streaming connector", () => {
  test("serializes, parses, and rejects tampered checkpoints", () => {
    const raw = WellerCursor.serialize(WellerCursor.initial);
    expect(WellerCursor.parse(raw)).toEqual(WellerCursor.initial);

    const tampered = JSON.parse(raw) as Record<string, unknown>;
    tampered.nextPage = 2;
    expect(() => WellerCursor.parse(JSON.stringify(tampered))).toThrow(
      /checksum|expectedTotal/i,
    );
  });

  test("streams full synthetic catalog across multiple durable chunks and emits batches on completion", async () => {
    const count = WELLER_MINIMUM + 7; // 460 vehicles => 46 pages
    const pages = makeSyntheticCatalog(count);
    const emitted: WellerCanonicalVehicle[] = [];
    const emittedYards: WellerYard[] = [];

    let cursor: unknown = WellerCursor.initial;
    let chunks = 0;

    while (true) {
      chunks++;
      const res = await Effect.runPromise(
        streamWellerInventory({
          startCursor: cursor,
          maxPages: 10,
          readPage: (page) => {
            const payload = pages.get(page);
            if (!payload) {
              return Effect.fail(
                new WellerProviderError("fixture", `Missing page ${page}`),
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

      cursor = WellerCursor.parse(WellerCursor.serialize(res.cursor));
      if (res.status === "complete") {
        expect(res.count).toBe(count);
        expect(res.cursor).toEqual(WellerCursor.complete);
        expect(res.accounting.recordsProcessed).toBe(count);
        expect(res.accounting.recordsRejected).toBe(0);
        break;
      }
      expect(res.status).toBe("paused");
      expect(res.pagesProcessed).toBe(10);
      expect(emitted).toHaveLength(0);
      expect(chunks).toBeLessThan(10);
    }

    expect(chunks).toBe(5);
    expect(emitted).toHaveLength(count);
    expect(emitted.find((v) => v.vin === makeValidVin(0))?.imageUrl).toBeNull();
    expect(emitted.find((v) => v.vin === makeValidVin(1))?.imageUrl).toContain(
      "ik.imagekit.io",
    );
    expect(emittedYards).toEqual([{ ...WELLER_YARD }]);
  });

  test("preserves checkpoint progress when a mid-chunk request defers", async () => {
    const pages = makeSyntheticCatalog(WELLER_MINIMUM + 5);
    let calls = 0;

    const res = await Effect.runPromise(
      streamWellerInventory({
        startCursor: WellerCursor.initial,
        maxPages: 5,
        readPage: (page) => {
          calls++;
          if (calls === 3) {
            return Effect.fail(
              new ProviderNotReadyDeferred({
                provider: "Weller Self Serve",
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
      expect(res.cursor.records).toHaveLength(20);
    }
  });

  test("propagates deferral when page 1 of a chunk defers with zero progress", async () => {
    const exit = await Effect.runPromiseExit(
      streamWellerInventory({
        startCursor: WellerCursor.initial,
        maxPages: 5,
        readPage: () =>
          Effect.fail(
            new ProviderNotReadyDeferred({
              provider: "Weller Self Serve",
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
    const pages = makeSyntheticCatalog(WELLER_MINIMUM + 5);

    const exit = await Effect.runPromiseExit(
      streamWellerInventory({
        startCursor: WellerCursor.initial,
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
