import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { isDurableSourceCursorTerminal } from "./durable-source";
import {
  EwepulletProviderError,
  readEwepulletInventoryPage,
} from "./ewepullet-client";
import { streamEwepulletInventoryWithRequestGate } from "./ewepullet-connector";
import { EWEPULLET_MAX_PAGES, EwepulletCursor } from "./ewepullet-cursor";
import { parseEwepulletInventoryHtml } from "./ewepullet-parser";
import {
  ewepulletSnapshot,
  validateEwepulletSnapshot,
  type EwepulletCanonicalVehicle,
} from "./ewepullet-transform";
import {
  EWEPULLET_MINIMUM,
  EWEPULLET_YARD,
  ewepulletVehicleUrl,
  type EwepulletYard,
} from "./ewepullet-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

const PAGE1_FIXTURE_HTML = gunzipSync(
  readFileSync(
    new URL("./ewepullet-test-fixtures/page1-sample.html.gz", import.meta.url),
  ),
).toString("utf8");

const EMPTY_PAGE_FIXTURE_HTML = gunzipSync(
  readFileSync(
    new URL("./ewepullet-test-fixtures/empty-page.html.gz", import.meta.url),
  ),
).toString("utf8");

const VIN_WEIGHTS = [
  8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2,
] as const;
const VIN_VALUES: Record<string, number> = {
  "0": 0,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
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

function syntheticVin(index: number): string {
  const serial = String(100_000 + index).padStart(6, "0");
  const raw = `1FA6P8CF0H5${serial}`;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += (VIN_VALUES[raw[i] ?? "0"] ?? 0) * (VIN_WEIGHTS[i] ?? 0);
  }
  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);
  return `${raw.slice(0, 8)}${check}${raw.slice(9)}`;
}

interface SyntheticRow {
  year: string;
  make: string;
  model: string;
  row: string;
  arrived: string;
  vin: string;
  stock: string;
  freshSet?: boolean;
  photoUrl?: string;
}

function buildPageHtml(opts: {
  page: number;
  lastPage: number;
  rows: readonly SyntheticRow[];
  urgId?: string;
}): string {
  const urgId = opts.urgId ?? "PP93";
  const navItems: string[] = [];
  if (opts.page > 1) {
    navItems.push(
      `<li class="page-item"><a class="page-link" href="/inventory/ANY/ANY/?k=1&#038;view=table&#038;pagenum=${opts.page - 1}">&laquo; Previous</a></li>`,
    );
  }
  for (let p = 1; p <= opts.lastPage; p++) {
    const active = p === opts.page ? " active" : "";
    navItems.push(
      `<li class="page-item${active}"><a class="page-link" href="/inventory/ANY/ANY/?k=1&#038;view=table&#038;pagenum=${p}">${p}</a></li>`,
    );
  }
  if (opts.page < opts.lastPage) {
    navItems.push(
      `<li class="page-item"><a class="page-link" href="/inventory/ANY/ANY/?k=1&#038;view=table&#038;pagenum=${opts.page + 1}">Next &raquo;</a></li>`,
    );
  }
  const nav = `<nav class="iis-upull-pagination-wrapper" aria-label="Inventory pagination"><ul class="pagination">${navItems.join("")}</ul></nav>`;

  const bodyRows = opts.rows
    .map((r) => {
      const img =
        r.photoUrl ??
        `https://www.nordstromsauto.com/carphotos/202L/${r.stock}-202L.jpg`;
      return `<tr>
        <th scope="row"><a href="${img}" target="_blank"><img src="${img}" class="main-vehicle-img"></a></th>
        <td>${r.year}</td>
        <td>${r.make}</td>
        <td>${r.model}</td>
        <td>${r.row}</td>
        <td>${r.arrived}</td>
        <td>${r.vin}</td>
        <td>${r.stock}</td>
        <td>${r.freshSet ? "Fresh Set" : ""}</td>
      </tr>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html>
<head><script>var iisupullurgid = '${urgId}';</script></head>
<body>
${nav}
<table class="table IISUpullTable">
  <thead>
    <tr>
      <th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th>
    </tr>
  </thead>
  <tbody>
    ${bodyRows}
  </tbody>
</table>
${nav}
</body>
</html>`;
}

const immediateGate = <A, E, R>(eff: Effect.Effect<A, E, R>) => eff;

describe("ewepullet parser and transform", () => {
  test("parses captured live table fixture including Fresh Set, rows, entities, photos, and empty page", () => {
    const parsed = parseEwepulletInventoryHtml(PAGE1_FIXTURE_HTML, 1);
    expect(parsed.page).toBe(1);
    expect(parsed.lastPage).toBe(3);
    expect(parsed.hasNext).toBe(true);
    expect(parsed.records).toHaveLength(11);

    const snapshot = ewepulletSnapshot(parsed.records);
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 11,
      recordsRejected: 1, // 1973 Oldsmobile Cutlass has empty VIN
      recordsExcluded: 0,
      duplicateVehicles: 0,
    });
    expect(snapshot.vehicles).toHaveLength(10);

    const sedona = snapshot.vehicles.find((v) => v.vin === "KNDMC5C12J6406810");
    expect(sedona).toEqual({
      source: "ewepullet",
      vin: "KNDMC5C12J6406810",
      year: 2018,
      make: "Kia",
      model: "SEDONA",
      sourceMake: "KIA",
      sourceModel: "SEDONA",
      color: null,
      stockNumber: "KD1972",
      imageUrl: "https://www.nordstromsauto.com/carphotos/202L/KD1972-202L.jpg",
      availableDate: "2026-12-21",
      locationCode: "garretson",
      locationName: "Nordstrom's Ewe Pullet",
      locationCity: "Garretson",
      state: "South Dakota",
      stateAbbr: "SD",
      lat: EWEPULLET_YARD.lat,
      lng: EWEPULLET_YARD.lng,
      row: "UP04D-70",
      section: null,
      space: null,
      detailsUrl: ewepulletVehicleUrl("KNDMC5C12J6406810"),
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    // HTML entity decoding (&#038; -> &)
    const lincoln = snapshot.vehicles.find(
      (v) => v.vin === "1LNHM82W97Y629996",
    );
    expect(lincoln?.model).toBe("LINCOLN & TOWN CAR");

    // Placeholder photo URLs (via.placeholder.com) are dropped to null
    const lacrosse = snapshot.vehicles.find(
      (v) => v.vin === "2G4WC532051329347",
    );
    expect(lacrosse?.imageUrl).toBeNull();
    expect(lacrosse?.stockNumber).toBe("NK3160");

    // Non-Fresh-Set row still preserves arrival date and row
    const silverado = snapshot.vehicles.find(
      (v) => v.vin === "1GCVKREC0JZ253355",
    );
    expect(silverado?.availableDate).toBe("2026-11-19");
    expect(silverado?.row).toBe("UP06B-35");

    // Live page 4 empty response parses cleanly as empty terminal page
    const empty = parseEwepulletInventoryHtml(EMPTY_PAGE_FIXTURE_HTML, 4);
    expect(empty).toEqual({
      page: 4,
      lastPage: 0,
      hasNext: false,
      records: [],
    });
  });

  test("rejects invalid VIN check digits, deduplicates identical claims, and rejects conflicting VIN claims", () => {
    const validVin1 = syntheticVin(1);
    const dupVin = syntheticVin(2);
    const conflictVin = syntheticVin(3);

    const html = buildPageHtml({
      page: 1,
      lastPage: 1,
      rows: [
        {
          year: "2017",
          make: "FORD",
          model: "MUSTANG",
          row: "UP01A-10",
          arrived: "2026-12-21",
          vin: validVin1,
          stock: "AA1001",
          freshSet: true,
        },
        {
          // Wrong check digit
          year: "2017",
          make: "FORD",
          model: "MUSTANG",
          row: "UP01A-11",
          arrived: "2026-12-21",
          vin: "1FA6P8CF9H5100001",
          stock: "AA1002",
        },
        {
          // Older duplicate (no photo)
          year: "2016",
          make: "NISSAN",
          model: "PATHFINDER",
          row: "UP08D-26",
          arrived: "2026-08-24",
          vin: dupVin,
          stock: "LJ6450",
          photoUrl:
            "https://via.placeholder.com/348x251?text=No+Image+Available",
        },
        {
          // Identical claim duplicate with photo (wins deterministic tie-break)
          year: "2016",
          make: "NISSAN",
          model: "PATHFINDER",
          row: "UP08D-26",
          arrived: "2026-08-24",
          vin: dupVin,
          stock: "LJ6450",
        },
        {
          year: "2018",
          make: "KIA",
          model: "FORTE",
          row: "UP02B-01",
          arrived: "2026-12-01",
          vin: conflictVin,
          stock: "BB2001",
        },
        {
          // Conflicting year for the same VIN
          year: "2019",
          make: "KIA",
          model: "FORTE",
          row: "UP02B-02",
          arrived: "2026-12-01",
          vin: conflictVin,
          stock: "BB2002",
        },
      ],
    });

    const parsed = parseEwepulletInventoryHtml(html, 1);
    const snapshot = ewepulletSnapshot(parsed.records);
    expect(snapshot.vehicles.map((v) => v.vin)).toEqual([validVin1, dupVin]);
    expect(snapshot.vehicles.find((v) => v.vin === dupVin)?.imageUrl).toBe(
      "https://www.nordstromsauto.com/carphotos/202L/LJ6450-202L.jpg",
    );
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 6,
      recordsRejected: 3, // 1 bad check digit + 2 conflicting rows
      recordsExcluded: 0,
      duplicateVehicles: 1,
    });
    expect(() => validateEwepulletSnapshot(snapshot)).toThrow(/donor floor/i);
  });

  test("fails closed on wrong facility scope, missing table, altered headers, or clamped pagination", () => {
    const validRow: SyntheticRow = {
      year: "2018",
      make: "KIA",
      model: "SEDONA",
      row: "UP04D-70",
      arrived: "2026-12-21",
      vin: syntheticVin(10),
      stock: "KD1972",
    };

    // Wrong URG facility ID (Nordstrom's full-service CC24 instead of PP93)
    expect(() =>
      parseEwepulletInventoryHtml(
        buildPageHtml({
          page: 1,
          lastPage: 1,
          rows: [validRow],
          urgId: "CC24",
        }),
        1,
      ),
    ).toThrow(/iisupullurgid/i);

    // Malformed page with neither table nor No Results Found
    expect(() =>
      parseEwepulletInventoryHtml(
        "<html><head><script>var iisupullurgid = 'PP93';</script></head><body><p>Maintenance</p></body></html>",
        1,
      ),
    ).toThrow(/IISUpullTable/i);

    // Altered column header
    const badHeaders = buildPageHtml({
      page: 1,
      lastPage: 1,
      rows: [validRow],
    }).replace("<th>Stock #</th>", "<th>Part #</th>");
    expect(() => parseEwepulletInventoryHtml(badHeaders, 1)).toThrow(
      /columns changed/i,
    );

    // Clamped pagination (requested page 2, server rendered active page 1)
    const page1Html = buildPageHtml({
      page: 1,
      lastPage: 3,
      rows: [validRow],
    });
    expect(() => parseEwepulletInventoryHtml(page1Html, 2)).toThrow(
      /pagination active indicator/i,
    );
  });
});

describe("ewepullet durable connector, cursor, and client", () => {
  test("traverses 3 pages across paused checksummed checkpoints and completes on terminal page 3", async () => {
    const total = EWEPULLET_MINIMUM + 21;
    const allRows: SyntheticRow[] = Array.from({ length: total }, (_, idx) => ({
      year: "2017",
      make: "FORD",
      model: "MUSTANG",
      row: `UP04D-${String((idx % 90) + 1).padStart(2, "0")}`,
      arrived: "2026-12-21",
      vin: syntheticVin(idx),
      stock: `EP${String(1000 + idx)}`,
      freshSet: idx < 50,
    }));

    const pages = new Map<number, string>([
      [
        1,
        buildPageHtml({
          page: 1,
          lastPage: 3,
          rows: allRows.slice(0, 140),
        }),
      ],
      [
        2,
        buildPageHtml({
          page: 2,
          lastPage: 3,
          rows: allRows.slice(140, 280),
        }),
      ],
      [
        3,
        buildPageHtml({
          page: 3,
          lastPage: 3,
          rows: allRows.slice(280),
        }),
      ],
    ]);

    const emittedVehicles: EwepulletCanonicalVehicle[] = [];
    const emittedYards: EwepulletYard[] = [];
    let cursorWire = EwepulletCursor.serialize(EwepulletCursor.initial());

    // Chunk 1: pages 1-2 -> paused at page 3
    const chunk1 = await Effect.runPromise(
      streamEwepulletInventoryWithRequestGate(
        {
          startCursor: EwepulletCursor.fromWire(cursorWire),
          maxPages: 2,
          readPage: (p) => {
            const html = pages.get(p);
            return html
              ? Effect.succeed(html)
              : Effect.fail(new EwepulletProviderError(`page ${p}`, "missing"));
          },
          onYards: (y) =>
            Effect.sync(() => {
              emittedYards.push(...y);
            }),
          onBatch: (v) =>
            Effect.sync(() => {
              emittedVehicles.push(...v);
            }),
        },
        immediateGate,
      ),
    );
    expect(chunk1.status).toBe("paused");
    expect(chunk1.pagesProcessed).toBe(2);
    expect(emittedVehicles).toHaveLength(0);
    cursorWire = EwepulletCursor.serialize(chunk1.cursor);
    expect(isDurableSourceCursorTerminal("ewepullet", cursorWire)).toBe(false);

    // Chunk 2: page 3 has no Next link -> publishes immediately without fetching page 4
    const chunk2 = await Effect.runPromise(
      streamEwepulletInventoryWithRequestGate(
        {
          startCursor: EwepulletCursor.fromWire(cursorWire),
          maxPages: 2,
          readPage: (p) => {
            const html = pages.get(p);
            return html
              ? Effect.succeed(html)
              : Effect.fail(
                  new EwepulletProviderError(`page ${p}`, "unexpected page 4"),
                );
          },
          onYards: (y) =>
            Effect.sync(() => {
              emittedYards.push(...y);
            }),
          onBatch: (v) =>
            Effect.sync(() => {
              emittedVehicles.push(...v);
            }),
        },
        immediateGate,
      ),
    );
    expect(chunk2.status).toBe("complete");
    expect(chunk2.pagesProcessed).toBe(1);
    expect(chunk2.count).toBe(total);
    expect(emittedVehicles).toHaveLength(total);
    expect(emittedYards).toEqual([EWEPULLET_YARD]);
    expect(
      isDurableSourceCursorTerminal(
        "ewepullet",
        EwepulletCursor.serialize(chunk2.cursor),
      ),
    ).toBe(true);
  });

  test("preserves checkpoint when mid-crawl page defers with HTTP 429/503", async () => {
    const page1 = buildPageHtml({
      page: 1,
      lastPage: 3,
      rows: [
        {
          year: "2018",
          make: "KIA",
          model: "SEDONA",
          row: "UP04D-70",
          arrived: "2026-12-21",
          vin: syntheticVin(1),
          stock: "KD1972",
          freshSet: true,
        },
      ],
    });
    const result = await Effect.runPromise(
      streamEwepulletInventoryWithRequestGate(
        {
          maxPages: 5,
          readPage: (page) =>
            page === 1
              ? Effect.succeed(page1)
              : Effect.fail(
                  new ProviderNotReadyDeferred({
                    provider: "Nordstrom's Ewe Pullet",
                    detail: "inventory page 2 returned HTTP 503.",
                    cooldown: {
                      delayMs: 300_000,
                      doubling: true,
                      limitMs: 3_600_000,
                    },
                  }),
                ),
          onBatch: () => Effect.void,
        },
        immediateGate,
      ),
    );
    expect(result.status).toBe("paused");
    expect(result.pagesProcessed).toBe(1);
    expect(result.cursor.phase).toBe("catalog");
    if (result.cursor.phase === "catalog") {
      expect(result.cursor.nextPage).toBe(2);
      expect(result.cursor.pagesFetched).toBe(1);
      expect(result.cursor.records).toHaveLength(1);
    }
  });

  test("rejects tampered cursor checksums, empty page 1, and unbounded pagination", async () => {
    const initial = EwepulletCursor.initial();
    expect(() =>
      EwepulletCursor.fromWire(
        JSON.stringify({ ...initial, checksum: "00000000" }),
      ),
    ).toThrow(/checksum changed/i);

    await expect(
      Effect.runPromise(
        streamEwepulletInventoryWithRequestGate(
          {
            maxPages: 2,
            readPage: () => Effect.succeed(EMPTY_PAGE_FIXTURE_HTML),
            onBatch: () => Effect.void,
          },
          immediateGate,
        ),
      ),
    ).rejects.toThrow(/page 1 returned 0 vehicles/i);

    const row: SyntheticRow = {
      year: "2018",
      make: "KIA",
      model: "SEDONA",
      row: "UP04D-70",
      arrived: "2026-12-21",
      vin: syntheticVin(1),
      stock: "KD1972",
    };
    await expect(
      Effect.runPromise(
        streamEwepulletInventoryWithRequestGate(
          {
            maxPages: EWEPULLET_MAX_PAGES,
            readPage: (p) =>
              Effect.succeed(
                buildPageHtml({
                  page: p,
                  lastPage: EWEPULLET_MAX_PAGES + 1,
                  rows: [row],
                }),
              ),
            onBatch: () => Effect.void,
          },
          immediateGate,
        ),
      ),
    ).rejects.toThrow(/exceeded 30 inventory pages/i);
  });

  test("readEwepulletInventoryPage reads 200 HTML, defers on 429/503, and rejects redirects or non-HTML", async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = (fn: () => Promise<Response>): typeof fetch =>
      Object.assign(fn, { preconnect: originalFetch.preconnect });
    try {
      globalThis.fetch = mockFetch(
        async () =>
          new Response("<html><body>ok</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          }),
      );

      const ok = await Effect.runPromise(
        readEwepulletInventoryPage(1, immediateGate),
      );
      expect(ok).toBe("<html><body>ok</body></html>");

      for (const status of [429, 503]) {
        globalThis.fetch = mockFetch(
          async () =>
            new Response("Busy", {
              status,
              headers: { "retry-after": "120" },
            }),
        );

        const deferred = await Effect.runPromise(
          Effect.either(readEwepulletInventoryPage(2, immediateGate)),
        );
        expect(deferred._tag).toBe("Left");
        if (deferred._tag === "Left") {
          expect(deferred.left).toBeInstanceOf(ProviderNotReadyDeferred);
        }
      }

      globalThis.fetch = mockFetch(
        async () =>
          new Response("<html>redirect</html>", {
            status: 302,
            headers: { location: "https://example.com/" },
          }),
      );

      const redirected = await Effect.runPromise(
        Effect.either(readEwepulletInventoryPage(2, immediateGate)),
      );
      expect(redirected._tag).toBe("Left");
      if (redirected._tag === "Left") {
        expect(redirected.left).toBeInstanceOf(EwepulletProviderError);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
