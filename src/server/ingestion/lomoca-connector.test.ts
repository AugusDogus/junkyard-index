import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { soakLomocaInventory } from "../../../scripts/soak-lomoca";
import { LomocaProviderError } from "./lomoca-client";
import {
  streamLomocaInventoryWithRequestGate,
  type LomocaStreamResult,
} from "./lomoca-connector";
import { LomocaCursor } from "./lomoca-cursor";
import {
  parseLomocaRestNonce,
  parseLomocaSearchPage,
  type LomocaRecord,
} from "./lomoca-parser";
import {
  lomocaSnapshot,
  validateLomocaSnapshot,
  type LomocaCanonicalVehicle,
} from "./lomoca-transform";
import {
  LOMOCA_MINIMUM,
  LOMOCA_PAGE_SIZE,
  LOMOCA_YARD,
  lomocaImageUrl,
  lomocaListingUrl,
  lomocaSearchPageUrl,
  type LomocaYard,
} from "./lomoca-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

interface FixtureSamples {
  capturedAt: string;
  trucksPageNonceScript: string;
  page1: {
    offset: number | string;
    total: number | string;
    perPage: number | string;
    items: { id: number | string; html: string }[];
  };
  pageMid: {
    offset: number | string;
    total: number | string;
    perPage: number | string;
    items: { id: number | string; html: string }[];
  };
  pageLast: {
    offset: number | string;
    total: number | string;
    perPage: number | string;
    items: { id: number | string; html: string }[];
  };
  lastPage: number;
}

const FIXTURES: FixtureSamples = JSON.parse(
  gunzipSync(
    readFileSync(
      join(import.meta.dir, "lomoca-test-fixtures", "samples.json.gz"),
    ),
  ).toString("utf8"),
) as FixtureSamples;

const passthroughGate: ProviderRequestGate = (effect) => effect;

function buildCardHtml(opts: {
  id: number;
  title: string;
  stock: string;
  vin: string;
  photo?: string | null;
}): string {
  const photoBlock =
    opts.photo === null
      ? ""
      : `<div class="truck-card__photo"><div class="photo"><picture>
          <source srcset="https://www.lomoca.com/wp-content/uploads/2026/12/a-10x8.webp" data-srcset="${opts.photo ?? `https://www.lomoca.com/wp-content/uploads/2026/12/truck-${opts.id}-640x480.webp`}" media="(min-width: 160px)">
          <source srcset="https://www.lomoca.com/wp-content/uploads/2026/12/a-10x8.webp" data-srcset="https://www.lomoca.com/wp-content/uploads/2026/12/truck-${opts.id}-160x120.webp" media="(min-width: 10px)">
          <img src="https://www.lomoca.com/wp-content/uploads/2026/12/a-10x8.webp" data-src="https://www.lomoca.com/wp-content/uploads/2026/12/a-10x8.webp">
        </picture></div></div>`;
  return `<a href="https://www.lomoca.com/trucks/${opts.id}/" class="truck-card">
    ${photoBlock}
    <div class="truck-card__title"><h3 class="heading"><span><span class="heading__heading">${opts.title}</span></span></h3></div>
    <div class="truck-card__specs"><ul class="specs">
      <li class="specs__item" data-label="Stock #"><div><span>Stock #</span></div><div>${opts.stock}</div></li>
      <li class="specs__item" data-label="VIN"><div><span>VIN</span></div><div>${opts.vin}</div></li>
    </ul></div>
  </a>`;
}

// Valid check-digit VIN generator for synthetic floor/pagination tests.
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_TRANSLIT: Record<string, number> = {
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

function makeValidVin(seq: number): string {
  const tail = String(100000 + seq).slice(-6);
  const base = `1XKDD40X0CJ${tail}`;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = base[i] ?? "0";
    const val = ch >= "0" && ch <= "9" ? Number(ch) : (VIN_TRANSLIT[ch] ?? 0);
    sum += val * (VIN_WEIGHTS[i] ?? 0);
  }
  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);
  return `${base.slice(0, 8)}${check}${base.slice(9)}`;
}

describe("Lomoca Heavy Truck Parts parser & metadata", () => {
  test("extracts public restNonce from captured /trucks/ page script", () => {
    const nonce = parseLomocaRestNonce(FIXTURES.trucksPageNonceScript);
    expect(nonce).toMatch(/^[a-f0-9]{6,64}$/i);
    expect(() =>
      parseLomocaRestNonce("<html><body>no nonce</body></html>"),
    ).toThrow(/restNonce/i);
  });

  test("validates listing URLs, search URLs, and skips 10px placeholder images", () => {
    expect(lomocaSearchPageUrl(1)).toBe(
      "https://www.lomoca.com/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=1&orderby=date-desc",
    );
    expect(() => lomocaSearchPageUrl(0)).toThrow();
    expect(lomocaListingUrl("https://www.lomoca.com/trucks/197315/")).toBe(
      "https://www.lomoca.com/trucks/197315/",
    );
    expect(lomocaListingUrl("https://evil.example/trucks/197315/")).toBeNull();
    expect(lomocaListingUrl("https://www.lomoca.com/parts/123/")).toBeNull();
    expect(
      lomocaImageUrl(
        "https://www.lomoca.com/wp-content/uploads/2026/12/truck-640x480.webp",
      ),
    ).toBe(
      "https://www.lomoca.com/wp-content/uploads/2026/12/truck-640x480.webp",
    );
    expect(
      lomocaImageUrl(
        "https://www.lomoca.com/wp-content/uploads/2026/12/truck-10x8.webp",
      ),
    ).toBeNull();
    expect(
      lomocaImageUrl("https://evil.example/wp-content/uploads/2026/12/a.webp"),
    ).toBeNull();
  });

  test("parses real captured page 1, mid page, and final page fixtures", () => {
    const p1 = parseLomocaSearchPage(JSON.stringify(FIXTURES.page1), 1);
    expect(p1.page).toBe(1);
    expect(p1.total).toBeGreaterThanOrEqual(LOMOCA_MINIMUM);
    expect(p1.records).toHaveLength(LOMOCA_PAGE_SIZE);

    const first = p1.records[0];
    expect(first?.id).toBe("116690");
    expect(first?.title).toBe("2012 Kenworth T800");
    expect(first?.stockNumber).toBe("KW-0940");
    expect(first?.vin).toBe("1XKDD40X3CJ957574");
    expect(first?.url).toBe("https://www.lomoca.com/trucks/197315/");
    expect(first?.imageUrl).toContain("640x480.webp");
    expect(first?.imageUrl).not.toContain("-10x");

    const pMid = parseLomocaSearchPage(JSON.stringify(FIXTURES.pageMid), 5);
    expect(pMid.records).toHaveLength(LOMOCA_PAGE_SIZE);

    const pLast = parseLomocaSearchPage(
      JSON.stringify(FIXTURES.pageLast),
      FIXTURES.lastPage,
    );
    expect(pLast.records.length).toBeGreaterThan(0);
    expect(pLast.records.length).toBeLessThanOrEqual(LOMOCA_PAGE_SIZE);
  });

  test("rejects mismatched offset, short non-final pages, duplicate listing ids, and invalid JSON", () => {
    expect(() => parseLomocaSearchPage("not-json", 1)).toThrow(/invalid JSON/);
    expect(() =>
      parseLomocaSearchPage(JSON.stringify(FIXTURES.page1), 2),
    ).toThrow(/mismatched offset/);

    const truncated = {
      ...FIXTURES.page1,
      items: FIXTURES.page1.items.slice(0, 10),
    };
    expect(() => parseLomocaSearchPage(JSON.stringify(truncated), 1)).toThrow(
      /expected 72/,
    );

    const dupItems = [...FIXTURES.page1.items];
    dupItems[1] = dupItems[0]!;
    expect(() =>
      parseLomocaSearchPage(
        JSON.stringify({ ...FIXTURES.page1, items: dupItems }),
        1,
      ),
    ).toThrow(/repeated listing id/);
  });
});

describe("Lomoca Heavy Truck Parts transform & snapshot validation", () => {
  test("parses multi-word makes, excludes core engines & equipment, and enforces VIN check digits", () => {
    const records: LomocaRecord[] = [
      {
        id: "115041",
        url: "https://www.lomoca.com/trucks/197001/",
        imageUrl:
          "https://www.lomoca.com/wp-content/uploads/2026/12/a-640x480.webp",
        title: "2019 Western Star 5700",
        stockNumber: "WS-0933",
        vin: "5KJJBHDR4KLKU5734",
      },
      {
        id: "110581",
        url: "https://www.lomoca.com/trucks/197002/",
        imageUrl:
          "https://www.lomoca.com/wp-content/uploads/2026/12/b-640x480.webp",
        title: "2024 IC Corporation PB105",
        stockNumber: "IN-0922",
        vin: "4DRBUC8P7RB044350",
      },
      {
        id: "63628",
        url: "https://www.lomoca.com/trucks/197003/",
        imageUrl:
          "https://www.lomoca.com/wp-content/uploads/2026/12/c-640x480.webp",
        title: "2012 Blue Bird All American/All Canadian",
        stockNumber: "BB-0817",
        vin: "1BABJCPHXCF283263",
      },
      {
        id: "35182",
        url: "https://www.lomoca.com/trucks/197004/",
        imageUrl:
          "https://www.lomoca.com/wp-content/uploads/2026/12/d-640x480.webp",
        title: "1976 GM/Chev (HD) 6500",
        stockNumber: "GM-0616",
        vin: "TCE676V561776",
      },
      {
        id: "112964",
        url: "https://www.lomoca.com/trucks/197005/",
        imageUrl:
          "https://www.lomoca.com/wp-content/uploads/2026/12/e-640x480.webp",
        title: "1977 Kenworth W900",
        stockNumber: "KW-0928",
        vin: "896719C",
      },
      // Excluded: non-road heavy equipment & forklift & standalone core engine
      {
        id: "116430",
        url: "https://www.lomoca.com/trucks/197263/",
        imageUrl: null,
        title: "1969 Caterpillar 955K",
        stockNumber: "CAT-955K",
        vin: "85J2301",
      },
      {
        id: "114620",
        url: "https://www.lomoca.com/trucks/197264/",
        imageUrl: null,
        title: "1965 John Deere Other",
        stockNumber: "JD-0931",
        vin: "Z04425X048338",
      },
      {
        id: "89732",
        url: "https://www.lomoca.com/trucks/197265/",
        imageUrl: null,
        title: "2003 Hyster H110XM",
        stockNumber: "FL-0001",
        vin: "Hyster Forklift",
      },
      {
        id: "38530",
        url: "https://www.lomoca.com/trucks/197266/",
        imageUrl: null,
        title: "2020 Mack Anthem",
        stockNumber: "MP8-0687",
        vin: "Core engine",
      },
      // Rejected: invalid ISO 3779 check digit
      {
        id: "35169",
        url: "https://www.lomoca.com/trucks/197267/",
        imageUrl: null,
        title: "2004 International 4300 Durastar",
        stockNumber: "IN-0383",
        vin: "1HTMMAAP54HA677983",
      },
    ];

    const snap = lomocaSnapshot(records);
    expect(snap.accounting.recordsExcluded).toBe(4);
    expect(snap.accounting.recordsProcessed).toBe(6);
    expect(snap.accounting.recordsRejected).toBe(1);
    expect(snap.accounting.duplicateVehicles).toBe(0);
    expect(snap.vehicles).toHaveLength(5);

    const byVin = new Map(snap.vehicles.map((v) => [v.vin, v]));
    expect(byVin.get("5KJJBHDR4KLKU5734")).toMatchObject({
      source: "lomoca",
      locationCode: "york",
      state: "Ontario",
      stateAbbr: "ON",
      year: 2019,
      make: "Western Star",
      model: "5700",
      stockNumber: "WS-0933",
      availableDate: null,
    });
    expect(byVin.get("4DRBUC8P7RB044350")).toMatchObject({
      make: "IC Corporation",
      model: "PB105",
    });
    expect(byVin.get("1BABJCPHXCF283263")).toMatchObject({
      make: "Blue Bird",
      model: "All American/All Canadian",
    });
    expect(byVin.get("TCE676V561776")).toMatchObject({
      year: 1976,
      make: "GMC",
      model: "6500",
    });
    expect(byVin.get("896719C")).toMatchObject({
      year: 1977,
      make: "Kenworth",
      model: "W900",
    });
  });

  test("rejects conflicting claims for the same VIN and deterministically deduplicates identical claims", () => {
    const vinA = makeValidVin(1);
    const vinB = makeValidVin(2);
    const snap = lomocaSnapshot([
      {
        id: "100",
        url: "https://www.lomoca.com/trucks/100/",
        imageUrl: null,
        title: "2015 Kenworth T800",
        stockNumber: "KW-100",
        vin: vinA,
      },
      {
        id: "200",
        url: "https://www.lomoca.com/trucks/200/",
        imageUrl: null,
        title: "2015 Kenworth T800",
        stockNumber: "KW-200",
        vin: vinA,
      },
      // Conflicting year/model for vinB -> both rejected
      {
        id: "300",
        url: "https://www.lomoca.com/trucks/300/",
        imageUrl: null,
        title: "2016 Kenworth T800",
        stockNumber: "KW-300",
        vin: vinB,
      },
      {
        id: "301",
        url: "https://www.lomoca.com/trucks/301/",
        imageUrl: null,
        title: "2017 Kenworth T680",
        stockNumber: "KW-301",
        vin: vinB,
      },
    ]);

    expect(snap.vehicles).toHaveLength(1);
    expect(snap.vehicles[0]?.stockNumber).toBe("KW-200");
    expect(snap.accounting.duplicateVehicles).toBe(1);
    expect(snap.accounting.recordsRejected).toBe(2);
    expect(snap.observedVins).toContain(vinB);
  });

  test("fails validation when accepted count falls below LOMOCA_MINIMUM floor", () => {
    const parsed1 = parseLomocaSearchPage(JSON.stringify(FIXTURES.page1), 1);
    const snap = lomocaSnapshot(parsed1.records);
    expect(() => validateLomocaSnapshot(snap)).toThrow(
      new RegExp(String(LOMOCA_MINIMUM)),
    );
  });
});

describe("Lomoca Heavy Truck Parts cursor & multi-chunk connector", () => {
  test("cursor round-trips wire JSON and rejects checksum tampering", () => {
    const init = LomocaCursor.initial();
    expect(LomocaCursor.fromWire(LomocaCursor.serialize(init))).toEqual(init);

    const done = LomocaCursor.complete();
    expect(LomocaCursor.fromWire(LomocaCursor.serialize(done))).toEqual(done);

    const tampered = JSON.stringify({ ...done, checksum: "00000000" });
    expect(() => LomocaCursor.fromWire(tampered)).toThrow(/checksum/i);
  });

  test("streams full multi-page catalog across paused checkpoints and replays complete cursor with zero fetches", async () => {
    const total = 180; // 3 pages (72 + 72 + 36), above LOMOCA_MINIMUM (164)
    const pages = new Map<number, string>();
    for (let page = 1; page <= 3; page++) {
      const start = (page - 1) * LOMOCA_PAGE_SIZE;
      const end = Math.min(total, start + LOMOCA_PAGE_SIZE);
      const items = [];
      for (let i = start; i < end; i++) {
        const id = 50000 + i;
        items.push({
          id,
          html: buildCardHtml({
            id,
            title: "2018 Kenworth T680",
            stock: `KW-${id}`,
            vin: makeValidVin(i + 10),
          }),
        });
      }
      pages.set(
        page,
        JSON.stringify({
          offset: page,
          total,
          perPage: LOMOCA_PAGE_SIZE,
          items,
        }),
      );
    }

    const batches: LomocaCanonicalVehicle[][] = [];
    const yards: LomocaYard[] = [];
    let nonceReads = 0;
    let pageReads = 0;

    const result: LomocaStreamResult = await soakLomocaInventory(
      async (startCursor, maxPages) =>
        Effect.runPromise(
          streamLomocaInventoryWithRequestGate(
            {
              startCursor,
              maxPages,
              readRestNonce: () =>
                Effect.sync(() => {
                  nonceReads++;
                  return "abcdef1234";
                }),
              readPage: (page, nonce) =>
                Effect.sync(() => {
                  expect(nonce).toBe("abcdef1234");
                  pageReads++;
                  return pages.get(page) ?? "";
                }),
              onYards: (y) =>
                Effect.sync(() => {
                  yards.push(...y);
                }),
              onBatch: (b) =>
                Effect.sync(() => {
                  batches.push(b);
                }),
            },
            passthroughGate,
          ),
        ),
      2, // 2 pages/chunk -> pauses after page 2, completes on chunk 2
    );

    expect(result.status).toBe("complete");
    expect(result.pagesProcessed).toBe(3);
    expect(result.count).toBe(total);
    expect(batches.flat()).toHaveLength(total);
    expect(yards).toEqual([LOMOCA_YARD]);
    expect(nonceReads).toBe(2);
    expect(pageReads).toBe(3);

    // Replaying the complete cursor performs zero fetches and emits zero batches.
    const replay = await Effect.runPromise(
      streamLomocaInventoryWithRequestGate(
        {
          startCursor: result.cursor,
          readRestNonce: () =>
            Effect.fail(
              new LomocaProviderError("unexpected", "should not fetch nonce"),
            ),
          readPage: () =>
            Effect.fail(
              new LomocaProviderError("unexpected", "should not fetch page"),
            ),
          onBatch: () => Effect.void,
        },
        passthroughGate,
      ),
    );
    expect(replay.status).toBe("complete");
    expect(replay.count).toBe(0);
    expect(replay.pagesProcessed).toBe(0);
  });

  test("fails closed on mid-census total drift and preserves checkpoints on page-2 deferral", async () => {
    const p1 = JSON.stringify({
      offset: 1,
      total: 180,
      perPage: LOMOCA_PAGE_SIZE,
      items: Array.from({ length: LOMOCA_PAGE_SIZE }, (_, i) => ({
        id: 60000 + i,
        html: buildCardHtml({
          id: 60000 + i,
          title: "2019 Peterbilt 579",
          stock: `PT-${i}`,
          vin: makeValidVin(i + 500),
        }),
      })),
    });

    // Deferral on page 2 after page 1 succeeded pauses cleanly with preserved checkpoint.
    const paused = await Effect.runPromise(
      streamLomocaInventoryWithRequestGate(
        {
          maxPages: 5,
          readRestNonce: () => Effect.succeed("deadbeef01"),
          readPage: (page) =>
            page === 1
              ? Effect.succeed(p1)
              : Effect.fail(
                  new ProviderNotReadyDeferred({
                    provider: "Lomoca Heavy Truck Parts",
                    detail: "search page 2 returned HTTP 429.",
                    cooldown: {
                      delayMs: 60_000,
                      doubling: true,
                      limitMs: 3_600_000,
                    },
                  }),
                ),
          onBatch: () => Effect.void,
        },
        passthroughGate,
      ),
    );
    expect(paused.status).toBe("paused");
    expect(paused.pagesProcessed).toBe(1);
    expect(paused.cursor.phase).toBe("catalog");
    if (paused.cursor.phase === "catalog") {
      expect(paused.cursor.nextPage).toBe(2);
      expect(paused.cursor.records).toHaveLength(LOMOCA_PAGE_SIZE);
    }

    // Mid-census total drift on page 2 fails closed with LomocaProviderError.
    const driftedP2 = JSON.stringify({
      offset: 2,
      total: 181,
      perPage: LOMOCA_PAGE_SIZE,
      items: Array.from({ length: LOMOCA_PAGE_SIZE }, (_, i) => ({
        id: 61000 + i,
        html: buildCardHtml({
          id: 61000 + i,
          title: "2019 Peterbilt 579",
          stock: `PT2-${i}`,
          vin: makeValidVin(i + 700),
        }),
      })),
    });

    const exit = await Effect.runPromiseExit(
      streamLomocaInventoryWithRequestGate(
        {
          startCursor: paused.cursor,
          maxPages: 5,
          readRestNonce: () => Effect.succeed("deadbeef01"),
          readPage: () => Effect.succeed(driftedP2),
          onBatch: () => Effect.void,
        },
        passthroughGate,
      ),
    );
    expect(exit._tag).toBe("Failure");
  });
});
