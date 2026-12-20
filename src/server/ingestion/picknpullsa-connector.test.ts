import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { PicknpullsaProviderError } from "./picknpullsa-client";
import { streamPicknpullsaInventory } from "./picknpullsa-connector";
import { PicknpullsaCursor } from "./picknpullsa-cursor";
import {
  parsePicknpullsaInventoryPage,
  type PicknpullsaRecord,
} from "./picknpullsa-parser";
import {
  type PicknpullsaCanonicalVehicle,
  parsePicknpullsaArrivalDate,
  parsePicknpullsaPowertrain,
  picknpullsaSnapshot,
  validatePicknpullsaSnapshot,
} from "./picknpullsa-transform";
import {
  PICKNPULLSA_CATALOG,
  PICKNPULLSA_MINIMUM,
  PICKNPULLSA_PAGE_SIZE,
  PICKNPULLSA_YARD,
  type PicknpullsaYard,
} from "./picknpullsa-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

interface PicknpullsaFixture {
  capturedAt: string;
  totalPages: number;
  page1Html: string;
  page150Html: string;
  pageLastHtml: string;
}

function loadFixture(): PicknpullsaFixture {
  const raw = readFileSync(
    new URL("./picknpullsa-test-fixtures/samples.json.gz", import.meta.url),
  );
  return JSON.parse(gunzipSync(raw).toString("utf8")) as PicknpullsaFixture;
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

function makeInventoryPageHtml(
  page: number,
  totalPages: number,
  rows: readonly PicknpullsaRecord[],
): string {
  const trHtml = rows
    .map(
      (r) => `<tr>
        <td data-l="Year">${r.year}</td>
        <td data-l="Make">${r.make}</td>
        <td data-l="Model">${r.model}</td>
        <td data-l="Color">${r.color}</td>
        <td data-l="Stock #" class="mono">${r.stock}</td>
        <td data-l="VIN" class="mono">${r.vin}</td>
        <td data-l="Engine">${r.engine}</td>
        <td data-l="Row">${r.row}</td>
        <td data-l="Arrival">${r.arrival}</td>
        <td data-l="Inquire"><button type="button">Ask</button></td>
      </tr>`,
    )
    .join("\n");
  return `<!doctype html><html><body>
    <table class="inv-table">
      <thead><tr>
        <th class="inv-sort-th"><a class="inv-sort" href="?sort=year_asc">Year <span>↕</span></a></th>
        <th>Make</th><th>Model</th><th>Color</th><th>Stock #</th><th>VIN</th><th>Engine</th><th>Row</th><th>Arrival</th><th>Inquire</th>
      </tr></thead>
      <tbody>${trHtml}</tbody>
    </table>
    <nav class="pager" aria-label="Inventory pages">
      <span class="cur">Page ${page} of ${totalPages}</span>
    </nav>
  </body></html>`;
}

function makeSyntheticCatalog(count: number): Map<number, string> {
  const pages = new Map<number, string>();
  const totalPages = Math.ceil(count / PICKNPULLSA_PAGE_SIZE);
  for (let page = 1; page <= totalPages; page++) {
    const start = (page - 1) * PICKNPULLSA_PAGE_SIZE;
    const end = Math.min(count, start + PICKNPULLSA_PAGE_SIZE);
    const rows: PicknpullsaRecord[] = [];
    for (let i = start; i < end; i++) {
      rows.push({
        year: "2016",
        make: i % 2 === 0 ? "FORD" : "CHEVROLET",
        model: i % 2 === 0 ? "FOCUS" : "SILVERADO",
        color: i === 0 ? "UNKNOWN" : "BLACK",
        stock: `PNP${String(200_000 + i)}`,
        vin: makeValidVin(i),
        engine: i % 3 === 0 ? "2.0L/AT" : i % 3 === 1 ? "5.3L /MT" : "",
        row: String(100 + (i % 500)),
        arrival: "12/17/26",
      });
    }
    pages.set(page, makeInventoryPageHtml(page, totalPages, rows));
  }
  return pages;
}

describe("picknpullsa parser and transform", () => {
  test("parses live page 1, page 150 (pre-1981), and final page fixtures cleanly", () => {
    const fixture = loadFixture();
    const p1 = parsePicknpullsaInventoryPage(fixture.page1Html, 1);
    expect(p1.page).toBe(1);
    expect(p1.totalPages).toBe(fixture.totalPages);
    expect(p1.records).toHaveLength(PICKNPULLSA_PAGE_SIZE);
    expect(p1.records[0]).toMatchObject({
      year: "2011",
      make: "FORD",
      model: "FOCUS",
      color: "BLACK",
      stock: "PNP026422",
      vin: "1FAHP3FN6BW112181",
      engine: "2.0L/AT",
      row: "669",
      arrival: "12/17/26",
    });

    const p150 = parsePicknpullsaInventoryPage(fixture.page150Html, 150);
    expect(p150.records).toHaveLength(PICKNPULLSA_PAGE_SIZE);
    expect(p150.records.some((r) => Number(r.year) < 1981)).toBe(true);

    const pLast = parsePicknpullsaInventoryPage(
      fixture.pageLastHtml,
      fixture.totalPages,
    );
    expect(pLast.page).toBe(fixture.totalPages);
    expect(pLast.totalPages).toBe(fixture.totalPages);
    expect(pLast.records.length).toBeGreaterThanOrEqual(1);
    expect(pLast.records.length).toBeLessThanOrEqual(PICKNPULLSA_PAGE_SIZE);
  });

  test("parses MM/DD/YY dates and Engine/Transmission tokens cleanly", () => {
    expect(parsePicknpullsaArrivalDate("12/17/26")).toBe("2026-12-17");
    expect(parsePicknpullsaArrivalDate("05/28/18")).toBe("2018-05-28");
    expect(parsePicknpullsaArrivalDate("01/03/2026")).toBe("2026-01-03");
    expect(parsePicknpullsaArrivalDate("02/30/26")).toBeNull();
    expect(parsePicknpullsaArrivalDate("")).toBeNull();

    expect(parsePicknpullsaPowertrain("2.0L/AT")).toEqual({
      engine: "2.0L",
      transmission: "Automatic",
    });
    expect(parsePicknpullsaPowertrain("4.3L /AT")).toEqual({
      engine: "4.3L",
      transmission: "Automatic",
    });
    expect(parsePicknpullsaPowertrain(", 2.0L/AT")).toEqual({
      engine: "2.0L",
      transmission: "Automatic",
    });
    expect(parsePicknpullsaPowertrain("/MT")).toEqual({
      engine: null,
      transmission: "Manual",
    });
    expect(parsePicknpullsaPowertrain("3.5L")).toEqual({
      engine: "3.5L",
      transmission: null,
    });
    expect(parsePicknpullsaPowertrain("")).toEqual({
      engine: null,
      transmission: null,
    });
  });

  test("fails closed on missing table, missing column, pager mismatch, or truncated page", () => {
    expect(() =>
      parsePicknpullsaInventoryPage("<html><body>No table</body></html>", 1),
    ).toThrow(/inv-table/i);

    const sampleRow: PicknpullsaRecord = {
      year: "2011",
      make: "FORD",
      model: "FOCUS",
      color: "BLACK",
      stock: "PNP026422",
      vin: "1FAHP3FN6BW112181",
      engine: "2.0L/AT",
      row: "669",
      arrival: "12/17/26",
    };

    const pageMismatch = makeInventoryPageHtml(2, 5, [sampleRow]);
    expect(() => parsePicknpullsaInventoryPage(pageMismatch, 1)).toThrow(
      /reported Page 2 of 5/i,
    );

    const truncatedMidPage = makeInventoryPageHtml(1, 5, [sampleRow]);
    expect(() => parsePicknpullsaInventoryPage(truncatedMidPage, 1)).toThrow(
      /returned 1 rows; expected 24/i,
    );

    const emptyLastPage = makeInventoryPageHtml(5, 5, []);
    expect(() => parsePicknpullsaInventoryPage(emptyLastPage, 5)).toThrow(
      /returned 0 rows/i,
    );
  });

  test("maps fields, rejects invalid/conflicting VINs, and enforces the 1,245-donor floor", () => {
    const validVin = makeValidVin(1);
    const conflictVin = makeValidVin(2);
    const snapshot = picknpullsaSnapshot([
      {
        year: "2011",
        make: "FORD",
        model: "FOCUS",
        color: "BLACK",
        stock: "PNP026422",
        vin: validVin,
        engine: "2.0L/AT",
        row: "669",
        arrival: "12/17/26",
      },
      {
        // Duplicate VIN with older date -> ignored deterministically.
        year: "2011",
        make: "FORD",
        model: "FOCUS",
        color: "BLACK",
        stock: "PNP026400",
        vin: validVin,
        engine: "2.0L/AT",
        row: "668",
        arrival: "12/10/26",
      },
      {
        // Classic pre-1981 serial accepted.
        year: "1973",
        make: "CHEVROLET",
        model: "EL CAMINO",
        color: "UNKNOWN",
        stock: "STK005247",
        vin: "1D80H3K469981",
        engine: "",
        row: "925",
        arrival: "01/03/19",
      },
      {
        // Conflicting VIN claims -> both rejected.
        year: "2012",
        make: "HONDA",
        model: "CIVIC",
        color: "SILVER",
        stock: "PNP099001",
        vin: conflictVin,
        engine: "1.8L/AT",
        row: "100",
        arrival: "12/17/26",
      },
      {
        year: "2013",
        make: "HONDA",
        model: "ACCORD",
        color: "RED",
        stock: "PNP099002",
        vin: conflictVin,
        engine: "2.4L/AT",
        row: "101",
        arrival: "12/17/26",
      },
      {
        // Bad check digit -> rejected.
        year: "2012",
        make: "FORD",
        model: "FOCUS",
        color: "WHITE",
        stock: "PNP099003",
        vin: "1FAHP3K21CL35195",
        engine: "2.0L/AT",
        row: "102",
        arrival: "12/17/26",
      },
    ]);

    expect(snapshot.vehicles).toHaveLength(2);
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 6,
      recordsRejected: 3,
      recordsExcluded: 0,
      duplicateVehicles: 1,
    });
    expect(snapshot.observedVins).toEqual([conflictVin]);

    const focus = snapshot.vehicles.find((v) => v.vin === validVin);
    expect(focus).toMatchObject({
      source: "picknpullsa",
      year: 2011,
      make: "Ford",
      model: "FOCUS",
      color: "BLACK",
      stockNumber: "PNP026422",
      availableDate: "2026-12-17",
      locationCode: PICKNPULLSA_YARD.code,
      locationName: PICKNPULLSA_YARD.name,
      locationCity: PICKNPULLSA_YARD.city,
      state: "Texas",
      stateAbbr: "TX",
      row: "669",
      detailsUrl: PICKNPULLSA_CATALOG,
      engine: "2.0L",
      transmission: "Automatic",
    });

    const elCamino = snapshot.vehicles.find((v) => v.vin === "1D80H3K469981");
    expect(elCamino).toMatchObject({
      year: 1973,
      make: "Chevrolet",
      model: "EL CAMINO",
      color: null,
      engine: null,
      transmission: null,
      availableDate: "2019-01-03",
    });

    expect(() => validatePicknpullsaSnapshot(snapshot)).toThrow(
      new RegExp(`${PICKNPULLSA_MINIMUM}-donor floor`),
    );
  });
});

describe("picknpullsa durable connector", () => {
  test("streams multi-chunk catalog through serialized checkpoints to completion", async () => {
    const total = 1_300;
    const pages = makeSyntheticCatalog(total);
    const emittedYards: PicknpullsaYard[] = [];
    const emittedVehicles: PicknpullsaCanonicalVehicle[] = [];

    let cursor: PicknpullsaCursor = PicknpullsaCursor.initial;
    let chunks = 0;

    while (true) {
      chunks++;
      const result = await Effect.runPromise(
        streamPicknpullsaInventory({
          startCursor: cursor,
          maxPages: 20,
          readPage: (page) => {
            const html = pages.get(page);
            return html
              ? Effect.succeed(html)
              : Effect.fail(
                  new PicknpullsaProviderError("test", `missing ${page}`),
                );
          },
          onYards: (yards) =>
            Effect.sync(() => {
              emittedYards.push(...yards);
            }),
          onBatch: (batch) =>
            Effect.sync(() => {
              emittedVehicles.push(...batch);
            }),
        }),
      );
      const wire = PicknpullsaCursor.serialize(result.cursor);
      cursor = PicknpullsaCursor.parse(wire);
      if (result.status === "complete") {
        expect(result.count).toBe(total);
        expect(result.accounting.recordsProcessed).toBe(total);
        expect(result.accounting.recordsRejected).toBe(0);
        break;
      }
      expect(chunks).toBeLessThan(10);
    }

    expect(chunks).toBe(3); // 55 pages at 20/chunk -> 20, 20, 15
    expect(cursor.phase).toBe("complete");
    expect(emittedYards).toEqual([PICKNPULLSA_YARD]);
    expect(emittedVehicles).toHaveLength(total);
    expect(
      emittedVehicles.find((v) => v.stockNumber === "PNP200000")?.color,
    ).toBeNull();
    expect(
      emittedVehicles.find((v) => v.stockNumber === "PNP200000")?.transmission,
    ).toBe("Automatic");
    expect(
      emittedVehicles.find((v) => v.stockNumber === "PNP200001")?.transmission,
    ).toBe("Manual");
    expect(
      emittedVehicles.find((v) => v.stockNumber === "PNP200002")?.engine,
    ).toBeNull();
  });

  test("fails closed on mid-crawl totalPages drift and tampered checksum", async () => {
    const pages = makeSyntheticCatalog(1_300);
    const first = await Effect.runPromise(
      streamPicknpullsaInventory({
        startCursor: PicknpullsaCursor.initial,
        maxPages: 2,
        readPage: (page) => Effect.succeed(pages.get(page) ?? ""),
        onBatch: () => Effect.void,
      }),
    );
    expect(first.status).toBe("paused");
    expect(first.cursor.phase).toBe("catalog");
    if (first.cursor.phase !== "catalog") throw new Error("expected catalog");

    const tampered = JSON.stringify({ ...first.cursor, nextPage: 4 });
    expect(() => PicknpullsaCursor.parse(tampered)).toThrow(/checksum/i);

    // Mutate page 3 to report totalPages = 56 instead of 55.
    const driftedPage3 = (pages.get(3) ?? "").replace(
      "Page 3 of 55",
      "Page 3 of 56",
    );
    await expect(
      Effect.runPromise(
        streamPicknpullsaInventory({
          startCursor: first.cursor,
          maxPages: 2,
          readPage: (page) =>
            Effect.succeed(page === 3 ? driftedPage3 : (pages.get(page) ?? "")),
          onBatch: () => Effect.void,
        }),
      ),
    ).rejects.toThrow(/total pages changed mid-crawl/i);
  });

  test("preserves checkpoint on mid-chunk deferral and surfaces page-1 deferral", async () => {
    const pages = makeSyntheticCatalog(1_300);
    const deferredError = new ProviderNotReadyDeferred({
      provider: "Pick-N-Pull San Antonio",
      detail: "inventory page 2 returned HTTP 503.",
      cooldown: { delayMs: 300_000, doubling: true, limitMs: 3_600_000 },
    });

    // Deferral on page 2 after page 1 succeeded pauses cleanly and saves page 1.
    const paused = await Effect.runPromise(
      streamPicknpullsaInventory({
        startCursor: PicknpullsaCursor.initial,
        maxPages: 5,
        readPage: (page) =>
          page === 2
            ? Effect.fail(deferredError)
            : Effect.succeed(pages.get(page) ?? ""),
        onBatch: () => Effect.void,
      }),
    );
    expect(paused.status).toBe("paused");
    expect(paused.pagesProcessed).toBe(1);
    expect(paused.cursor.phase).toBe("catalog");
    if (paused.cursor.phase === "catalog") {
      expect(paused.cursor.nextPage).toBe(2);
      expect(paused.cursor.records).toHaveLength(PICKNPULLSA_PAGE_SIZE);
    }

    // Deferral on first page of chunk propagates to container cooldown handler.
    await expect(
      Effect.runPromise(
        streamPicknpullsaInventory({
          startCursor: paused.cursor,
          maxPages: 5,
          readPage: () => Effect.fail(deferredError),
          onBatch: () => Effect.void,
        }),
      ),
    ).rejects.toThrow(/HTTP 503/);
  });
});
