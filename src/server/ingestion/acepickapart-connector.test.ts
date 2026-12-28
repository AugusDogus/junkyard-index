import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import {
  AcepickapartProviderError,
  createAcepickapartRequestGate,
} from "./acepickapart-client";
import { streamAcepickapartInventoryWithRequestGate } from "./acepickapart-connector";
import { AcepickapartCursor } from "./acepickapart-cursor";
import {
  parseAcepickapartMakeTable,
  parseAcepickapartMakes,
  type AcepickapartRecord,
} from "./acepickapart-parser";
import {
  acepickapartSnapshot,
  validateAcepickapartSnapshot,
  type AcepickapartCanonicalVehicle,
} from "./acepickapart-transform";
import {
  ACEPICKAPART_MINIMUM,
  ACEPICKAPART_YARD,
  acepickapartImageUrl,
  acepickapartMakeUrl,
} from "./acepickapart-yard-metadata";
import { connectorChunkMetrics } from "./connector-chunk";
import { PausedChunkWait } from "./paused-chunk-wait";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

interface FixtureSamples {
  capturedAt: string;
  makesHtml: string;
  tables: Record<string, string>;
}

const fixtures: FixtureSamples = JSON.parse(
  gunzipSync(
    readFileSync(
      resolve(
        import.meta.dirname,
        "acepickapart-test-fixtures/samples.json.gz",
      ),
    ),
  ).toString("utf8"),
) as FixtureSamples;

const passthroughGate: ProviderRequestGate = (request) => request;

function makeRecord(
  index: number,
  overrides: Partial<AcepickapartRecord> = {},
): AcepickapartRecord {
  const stock = `F${String(40000 + index)}`;
  return {
    stockNumber: stock,
    year: 2010 + (index % 15),
    make: "FORD",
    model: "FUSION",
    color: "WHITE",
    engine: "4 CYL-2.0",
    transmission: "AUTO",
    row: String(100 + (index % 400)),
    availableDate: "2026-12-20",
    imageUrl: `https://acepickapart.com/ProductFolders/${stock}/${stock}A.jpg`,
    inYard: true,
    ...overrides,
  };
}

function makeTableHtml(rows: readonly string[]): string {
  return `<table class="table table-condensed table-hover">
    <tr class="head-tr">
      <td class="head-td" width="150">Image</td>
      <td class="head-td"> Year</td>
      <td class="head-td"> Make</td>
      <td class="head-td"> Model</td>
      <td class="head-td"> Exterior</td>
      <td class="head-td"> Interior</td>
      <td class="head-td"> Engine</td>
      <td class="head-td"> Trans</td>
      <td class="head-td"> Stock #</td>
      <td class="head-td"> Row</td>
      <td class="head-td"> Date In Yard</td>
    </tr>
    ${rows.join("\n")}
  </table>`;
}

function makeTableRow(record: AcepickapartRecord): string {
  const img = record.imageUrl
    ? `<div class="mobile-inline"><a href="#"><img class="RowImage" data-image="../ProductFolders/${record.stockNumber}/${record.stockNumber}A.jpg" src="../ProductFolders/${record.stockNumber}/${record.stockNumber}A.jpg"></a></div>`
    : "";
  const date = record.availableDate
    ? (() => {
        const [y, m, d] = record.availableDate.split("-");
        return `${Number(m)}/${Number(d)}/${y}`;
      })()
    : "&nbsp;";
  return `<tr><td>${img}</td><td>${record.year ?? ""}</td><td>${record.make ?? ""}</td><td>${record.model ?? ""}</td><td>${record.color ?? ""}</td><td>GREY</td><td>${record.engine ?? ""}</td><td>${record.transmission ?? ""}</td><td>${record.stockNumber}</td><td>${record.inYard ? (record.row ?? "") : "NOT IN"}</td><td>${date}</td></tr>`;
}

describe("acepickapart metadata and URL normalization", () => {
  it("normalizes relative ProductFolders image URLs and rejects foreign hosts or traversal", () => {
    expect(acepickapartImageUrl("../ProductFolders/F31456/F31456A.jpg")).toBe(
      "https://acepickapart.com/ProductFolders/F31456/F31456A.jpg",
    );
    expect(
      acepickapartImageUrl(
        "https://www.acepickapart.com/ProductFolders/F31456/F31456B.JPG?v=1",
      ),
    ).toBe("https://acepickapart.com/ProductFolders/F31456/F31456B.JPG");
    expect(
      acepickapartImageUrl("https://evil.example/ProductFolders/a/b.jpg"),
    ).toBeNull();
    expect(acepickapartImageUrl("../wp-content/uploads/logo.png")).toBeNull();
    expect(acepickapartImageUrl("../ProductFolders/F1/script.php")).toBeNull();
    expect(acepickapartMakeUrl("LAND ROVER")).toBe(
      "https://acepickapart.com/wp-content/themes/jupiter/ajax.php?inner_search=true&make=LAND%20ROVER",
    );
  });
});

describe("acepickapart parser against real captured fixtures", () => {
  it("parses all makes from captured /search-inventory/ HTML", () => {
    const makes = parseAcepickapartMakes(fixtures.makesHtml);
    expect(makes.length).toBeGreaterThanOrEqual(40);
    expect(makes).toContain("ACURA");
    expect(makes).toContain("FORD");
    expect(makes).toContain("LAND ROVER");
    expect(makes).toContain("SUBARU");
  });

  it("fails closed on truncated, missing-select, or suspiciously short makes page", () => {
    expect(() => parseAcepickapartMakes("<html><body>no close")).toThrow(
      /truncated/i,
    );
    expect(() =>
      parseAcepickapartMakes(
        "<html><body><select id='other'></select></body></html>",
      ),
    ).toThrow(/search_make/i);
    const tenMakes = Array.from(
      { length: 10 },
      (_, i) => `<option value="M${i}">M${i}</option>`,
    ).join("");
    expect(() =>
      parseAcepickapartMakes(
        `<html><body><select id="search_make">${tenMakes}</select></body></html>`,
      ),
    ).toThrow(/expected at least 25/i);
  });

  it("parses real captured ACURA and SUBARU AJAX tables including NOT IN rows and dotted stock numbers", () => {
    const acura = parseAcepickapartMakeTable(
      fixtures.tables.ACURA ?? "",
      "ACURA",
    );
    const subaru = parseAcepickapartMakeTable(
      fixtures.tables.SUBARU ?? "",
      "SUBARU",
    );
    expect(acura.length).toBeGreaterThan(10);
    expect(subaru.length).toBeGreaterThan(5);

    const inYard = acura.filter((r) => r.inYard);
    const notIn = acura.filter((r) => !r.inYard);
    expect(inYard.length).toBeGreaterThan(0);
    expect(notIn.length).toBeGreaterThan(0);

    const first = inYard[0];
    expect(first).toBeDefined();
    expect(first?.year).toBeGreaterThanOrEqual(1985);
    expect(first?.make).toBe("ACURA");
    expect(first?.stockNumber.length).toBeGreaterThan(0);
    expect(first?.row).not.toBeNull();
    expect(first?.availableDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first?.imageUrl).toMatch(
      /^https:\/\/acepickapart\.com\/ProductFolders\//,
    );

    for (const row of notIn) {
      expect(row.row).toBeNull();
    }
  });

  it("rejects empty tables, malformed rows, make mismatches, and unknown Row values while safely ignoring invalid numeric entities", () => {
    expect(() =>
      parseAcepickapartMakeTable("<div>no table</div>", "FORD"),
    ).toThrow(/missing complete/i);
    expect(() =>
      parseAcepickapartMakeTable(
        "<table><tr><td>Wrong</td><td>Headers</td></tr></table>",
        "FORD",
      ),
    ).toThrow(/header mismatch/i);
    // Header-only table for a listed make must fail closed
    expect(() => parseAcepickapartMakeTable(makeTableHtml([]), "FORD")).toThrow(
      /0 rows/i,
    );
    // Unclosed <td> cells in a non-empty <tr> must fail closed instead of silent skip
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml(["<tr><td>unclosed cell</tr>"]),
        "FORD",
      ),
    ).toThrow(/has 0 cells/i);
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml(["<tr><td>only</td><td>two</td></tr>"]),
        "FORD",
      ),
    ).toThrow(/has 2 cells/i);
    // Row make must match requested make
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml([makeTableRow(makeRecord(1, { make: "CHEVROLET" }))]),
        "FORD",
      ),
    ).toThrow(/mismatched make/i);
    // Unknown Row text like SOLD or CRUSHED must fail closed
    expect(() =>
      parseAcepickapartMakeTable(
        makeTableHtml([makeTableRow(makeRecord(1, { row: "SOLD" }))]),
        "FORD",
      ),
    ).toThrow(/unrecognized Row/i);
    // Blank Row counts as not in yard; invalid numeric entity does not throw RangeError
    const parsed = parseAcepickapartMakeTable(
      makeTableHtml([
        `<tr><td></td><td>2015</td><td>FORD</td><td>FUSION &#99999999;</td><td>WHITE</td><td>GREY</td><td>4 CYL-2.0</td><td>AUTO</td><td>F99001</td><td>&nbsp;</td><td>&nbsp;</td></tr>`,
      ]),
      "FORD",
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.inYard).toBe(false);
    expect(parsed[0]?.row).toBeNull();
    expect(parsed[0]?.model).toBe("FUSION");
  });
});

describe("acepickapart transform and VehicleKey invariants", () => {
  it("emits ~nv1 synthetic keys, excludes NOT IN rows with accurate chunk metrics, strips CYL- placeholders, and never emits observed-only synthetic keys", () => {
    const records: AcepickapartRecord[] = [
      makeRecord(1, {
        stockNumber: "F29387.",
        color: "DARK BLUE",
        engine: "CYL-",
      }),
      // Pre-yard staging row -> excluded (counted in recordsProcessed and recordsExcluded)
      makeRecord(2, {
        inYard: false,
        row: null,
        availableDate: null,
        imageUrl: null,
      }),
      // Invalid year -> rejected, and MUST NOT appear in observedVins
      makeRecord(3, { stockNumber: "FBADYR", year: 1700 }),
      // Conflicting identity on same stock -> both rejected, MUST NOT appear in observedVins
      makeRecord(4, {
        stockNumber: "FCONFLICT",
        year: 2015,
        make: "FORD",
        model: "FUSION",
      }),
      makeRecord(5, {
        stockNumber: "FCONFLICT",
        year: 2018,
        make: "HONDA",
        model: "CIVIC",
      }),
      // Exact duplicate on same stock -> deduplicated cleanly, newer date wins
      makeRecord(6, {
        stockNumber: "FDUP01",
        year: 2016,
        make: "TOYOTA",
        model: "CAMRY",
        availableDate: "2026-11-01",
        imageUrl: null,
      }),
      makeRecord(7, {
        stockNumber: "FDUP01",
        year: 2016,
        make: "TOYOTA",
        model: "CAMRY",
        availableDate: "2026-12-20",
        imageUrl: "https://acepickapart.com/ProductFolders/FDUP01/FDUP01A.jpg",
      }),
    ];

    const snapshot = acepickapartSnapshot(records);
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 7,
      recordsRejected: 3,
      recordsExcluded: 1,
      duplicateVehicles: 1,
    });
    // connectorChunkMetrics subtracts recordsExcluded from recordsProcessed -> 6 eligible rows
    const metrics = connectorChunkMetrics(
      {
        count: snapshot.vehicles.length,
        errors: [],
        accounting: snapshot.accounting,
      },
      snapshot.vehicles.length,
    );
    expect(metrics.vehiclesProcessed).toBe(6);
    expect(metrics.rejectedVehicles).toBe(3);
    expect(metrics.duplicateVehicles).toBe(1);

    expect(snapshot.vehicles.length).toBe(2);

    const byStock = new Map(snapshot.vehicles.map((v) => [v.stockNumber, v]));
    const dotted = byStock.get("F29387.");
    expect(dotted?.vin).toBe("~nv1:acepickapart:jacksonville:F29387.:g1");
    expect(VehicleKey.isSynthetic(dotted?.vin ?? "")).toBe(true);
    expect(VehicleKey.parse(dotted?.vin ?? "")).toEqual({
      source: "acepickapart",
      yard: "jacksonville",
      idNorm: "F29387.",
      gen: 1,
    });
    expect(dotted?.color).toBe("Dark Blue");
    expect(dotted?.engine).toBeNull();
    expect(dotted?.detailsUrl).toBeNull();

    const deduped = byStock.get("FDUP01");
    expect(deduped?.availableDate).toBe("2026-12-20");
    expect(deduped?.imageUrl).toBe(
      "https://acepickapart.com/ProductFolders/FDUP01/FDUP01A.jpg",
    );

    // Every synthetic key in observedVins MUST be in vehicles (planYardChanges invariant).
    const listedKeys = new Set(snapshot.vehicles.map((v) => v.vin));
    expect(snapshot.observedVins.length).toBe(listedKeys.size);
    for (const key of snapshot.observedVins) {
      expect(listedKeys.has(key)).toBe(true);
    }
    expect(snapshot.observedVins.some((k) => k.includes("FBADYR"))).toBe(false);
    expect(snapshot.observedVins.some((k) => k.includes("FCONFLICT"))).toBe(
      false,
    );
  });

  it("enforces the minimum floor and rejection threshold", () => {
    const tooFew = acepickapartSnapshot([makeRecord(1)]);
    expect(() => validateAcepickapartSnapshot(tooFew)).toThrow(/floor/i);

    const healthy = acepickapartSnapshot(
      Array.from({ length: ACEPICKAPART_MINIMUM }, (_, i) => makeRecord(i + 1)),
    );
    expect(() => validateAcepickapartSnapshot(healthy)).not.toThrow();
  });
});

describe("acepickapart durable cursor, concurrency isolation, and chunked connector", () => {
  it("streams across multiple durable chunks, preserves checkpoints, and rejects tampered cursors", async () => {
    const makes = Array.from({ length: 26 }, (_, i) => `MAKE_${i + 1}`);
    const makesHtml = `<html><body><select id="search_make"><option value="">- Select Make -</option>${makes
      .map((m) => `<option value="${m}">${m}</option>`)
      .join("")}</select></body></html>`;

    const perMake = Math.ceil(ACEPICKAPART_MINIMUM / makes.length) + 1;
    let serial = 0;
    const tables = new Map<string, string>();
    for (const make of makes) {
      const rows: string[] = [];
      for (let i = 0; i < perMake; i++) {
        serial++;
        rows.push(
          makeTableRow(makeRecord(serial, { make, model: `MODEL_${i}` })),
        );
      }
      tables.set(make, makeTableHtml(rows));
    }

    const batches: AcepickapartCanonicalVehicle[][] = [];
    const seenYards: unknown[] = [];

    // Chunk 1: makes page + 10 make tables
    const chunk1 = await Effect.runPromise(
      streamAcepickapartInventoryWithRequestGate(
        {
          maxPages: 11,
          readMakesPage: () => Effect.succeed(makesHtml),
          readMakeTable: (make) => Effect.succeed(tables.get(make) ?? ""),
          onBatch: (batch) =>
            Effect.sync(() => {
              batches.push(batch);
            }),
          onYards: (yards) =>
            Effect.sync(() => {
              seenYards.push(...yards);
            }),
        },
        passthroughGate,
      ),
    );
    expect(chunk1.status).toBe("paused");
    expect(chunk1.pagesProcessed).toBe(11);
    expect(chunk1.cursor.phase).toBe("catalog");
    expect(batches.length).toBe(0);

    // Tampered wire cursor must be rejected
    const wire = AcepickapartCursor.serialize(chunk1.cursor);
    const tampered = wire.replace('"nextMakeIndex":10', '"nextMakeIndex":9');
    expect(() => AcepickapartCursor.fromWire(tampered)).toThrow(/checksum/i);

    // Chunk 2: remaining 16 make tables -> completes and emits batches + yard
    const chunk2 = await Effect.runPromise(
      streamAcepickapartInventoryWithRequestGate(
        {
          startCursor: AcepickapartCursor.fromWire(wire),
          maxPages: 20,
          readMakesPage: () =>
            Effect.fail(
              new AcepickapartProviderError(
                "unexpected",
                "should not re-fetch makes",
              ),
            ),
          readMakeTable: (make) => Effect.succeed(tables.get(make) ?? ""),
          onBatch: (batch) =>
            Effect.sync(() => {
              batches.push(batch);
            }),
          onYards: (yards) =>
            Effect.sync(() => {
              seenYards.push(...yards);
            }),
        },
        passthroughGate,
      ),
    );

    expect(chunk2.status).toBe("complete");
    expect(chunk2.cursor.phase).toBe("complete");
    expect(chunk2.pagesProcessed).toBe(16);
    expect(chunk2.count).toBe(serial);
    expect(chunk2.observedVins.length).toBe(serial);
    expect(batches.flat().length).toBe(serial);
    expect(seenYards).toEqual([ACEPICKAPART_YARD]);
  });

  it("pauses cleanly on mid-chunk ProviderNotReadyDeferred and records cooldown wait via PausedChunkWait", async () => {
    const makes = Array.from({ length: 26 }, (_, i) => `MAKE_${i + 1}`);
    const makesHtml = `<html><body><select id="search_make">${makes
      .map((m) => `<option value="${m}">${m}</option>`)
      .join("")}</select></body></html>`;

    let calls = 0;
    const { result: res, wait } = await PausedChunkWait.around(() =>
      Effect.runPromise(
        PausedChunkWait.bind(
          streamAcepickapartInventoryWithRequestGate(
            {
              maxPages: 5,
              readMakesPage: () => Effect.succeed(makesHtml),
              readMakeTable: (make) => {
                calls++;
                if (calls === 2) {
                  return Effect.fail(
                    new ProviderNotReadyDeferred({
                      provider: "Ace Pick-A-Part",
                      detail: "make MAKE_2 table returned HTTP 429.",
                      cooldown: {
                        delayMs: 900_000,
                        doubling: true,
                        limitMs: 3_600_000,
                      },
                    }),
                  );
                }
                return Effect.succeed(
                  makeTableHtml([makeTableRow(makeRecord(1, { make }))]),
                );
              },
              onBatch: () => Effect.void,
            },
            passthroughGate,
          ),
        ),
      ),
    );

    expect(res.status).toBe("paused");
    expect(res.pagesProcessed).toBe(2);
    expect(res.cursor.phase).toBe("catalog");
    if (res.cursor.phase === "catalog") {
      expect(res.cursor.nextMakeIndex).toBe(1);
      expect(res.cursor.records.length).toBe(1);
    }
    expect(wait).not.toBeNull();
    expect(wait?.cooldown.delayMs).toBe(900_000);
    expect(wait?.message).toContain("HTTP 429");
  });

  it("isolates per-chunk request gates so concurrent or interrupted chunks never block each other", async () => {
    const gateA = createAcepickapartRequestGate(10);
    const gateB = createAcepickapartRequestGate(10);

    // Gate A hangs forever on a never-resolving effect; Gate B must still complete immediately.
    const fiberA = Effect.runFork(gateA(Effect.never));
    const valueB = await Effect.runPromise(gateB(Effect.succeed("ok")));
    expect(valueB).toBe("ok");
    await Effect.runPromise(fiberA.interruptAsFork(fiberA.id()));
  });
});
