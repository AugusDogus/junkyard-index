import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { isDurableSourceCursorTerminal } from "./durable-source";
import { JandjProviderError, readJandjProductsPage } from "./jandj-client";
import { streamJandjInventoryWithRequestGate } from "./jandj-connector";
import { JandjCursor } from "./jandj-cursor";
import { mergeJandjDonorRecords, parseJandjProductsPage } from "./jandj-parser";
import {
  jandjSnapshot,
  validateJandjSnapshot,
  type JandjCanonicalVehicle,
} from "./jandj-transform";
import {
  JANDJ_MINIMUM,
  JANDJ_YARD,
  jandjStockUrl,
  type JandjYard,
} from "./jandj-yard-metadata";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";

const FIXTURE_JSON = gunzipSync(
  readFileSync(
    new URL("./jandj-test-fixtures/page1-sample.json.gz", import.meta.url),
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

function buildProduct(opts: {
  id: number;
  vin: string;
  stock: string;
  year?: number;
  make?: string;
  model?: string;
  color?: string;
  colorCode?: string;
  litres?: string;
  transmission?: string;
  createdAt?: string;
}) {
  const year = opts.year ?? 2017;
  const make = opts.make ?? "Ford";
  const model = opts.model ?? "Mustang";
  const tags = [
    `donor_vehicle.vin_${opts.vin}`,
    `stock_id_${opts.stock}`,
    `donor_vehicle.veh_production_year_${year}`,
    `donor_vehicle.veh_make_model_${make} ${model}`,
    `donor_vehicle.veh_make_${make}`,
    `donor_vehicle.veh_model_${model}`,
    `make_model_${make} ${model}`,
    `make_${make}`,
    `model_${model}`,
  ];
  if (opts.colorCode) {
    tags.push(`donor_vehicle.veh_exterior_color_code_${opts.colorCode}`);
  }
  if (opts.color) {
    tags.push(`donor_vehicle.veh_exterior_color_${opts.color}`);
  }
  if (opts.litres) {
    tags.push(`donor_vehicle.veh_engine_size_litres_${opts.litres}`);
  }
  if (opts.transmission) {
    tags.push(`donor_vehicle.veh_transmission_type_${opts.transmission}`);
  }
  return {
    id: opts.id,
    created_at: opts.createdAt ?? "2026-12-20T12:00:00-05:00",
    tags,
  };
}

const immediateGate = <A, E, R>(eff: Effect.Effect<A, E, R>) => eff;

describe("jandj parser and transform", () => {
  test("parses the captured live J & J Auto Wrecking fixture without prefix collisions", () => {
    const parsed = parseJandjProductsPage(FIXTURE_JSON, 1);
    expect(parsed.productCount).toBe(40);
    expect(parsed.productsWithoutVin).toBe(0);
    expect(parsed.donors).toHaveLength(12);

    const snapshot = jandjSnapshot(parsed.donors, parsed.productsWithoutVin);
    expect(snapshot.accounting).toEqual({
      recordsProcessed: 12,
      recordsRejected: 0,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    });
    expect(snapshot.vehicles).toHaveLength(12);

    const z4 = snapshot.vehicles.find((v) => v.vin === "4USBT53525LU10545");
    expect(z4).toEqual({
      source: "jandj",
      vin: "4USBT53525LU10545",
      year: 2005,
      make: "BMW",
      model: "Z4",
      sourceMake: "BMW",
      sourceModel: "Z4",
      color: "Toledoblau Metallic",
      stockNumber: "9817",
      imageUrl: null,
      availableDate: "2026-12-23",
      locationCode: "marshallville",
      locationName: "J & J Auto Wrecking",
      locationCity: "Marshallville",
      state: "Ohio",
      stateAbbr: "OH",
      lat: JANDJ_YARD.lat,
      lng: JANDJ_YARD.lng,
      row: null,
      section: null,
      space: null,
      detailsUrl: jandjStockUrl("9817"),
      partsUrl: null,
      pricesUrl: null,
      engine: "3.0L",
      trim: null,
      transmission: "Automatic",
    });

    // Ensures donor_vehicle.veh_make_model_Ram 2500 never masks donor_vehicle.veh_make_Ram
    // and donor_vehicle.veh_exterior_color_code_PAU never masks donor_vehicle.veh_exterior_color_Gray.
    const ram = snapshot.vehicles.find((v) => v.vin === "3C6UR5FL0MG683154");
    expect(ram?.make).toBe("Ram");
    expect(ram?.model).toBe("2500");
    expect(ram?.color).toBe("Gray");
    expect(ram?.engine).toBe("6.7L");
    expect(ram?.stockNumber).toBe("9848");
    expect(ram?.detailsUrl).toBe(jandjStockUrl("9848"));
  });

  test("rejects invalid VIN check digits and conflicting donor claims without repair", () => {
    const page1 = parseJandjProductsPage(
      JSON.stringify({
        products: [
          buildProduct({
            id: 1,
            vin: syntheticVin(1),
            stock: "1001",
            make: "Ford",
            model: "Mustang",
          }),
          buildProduct({
            id: 2,
            vin: "1FA6P8CF9H5100001", // wrong check digit
            stock: "1002",
          }),
          buildProduct({
            id: 3,
            vin: syntheticVin(3),
            stock: "1003",
            year: 2018,
            make: "BMW",
            model: "M3",
          }),
        ],
      }),
      1,
    );
    const page2 = parseJandjProductsPage(
      JSON.stringify({
        products: [
          buildProduct({
            id: 4,
            vin: syntheticVin(3),
            stock: "1003",
            year: 2019, // conflicts with 2018 on page 1
            make: "BMW",
            model: "M3",
          }),
        ],
      }),
      2,
    );
    const merged = mergeJandjDonorRecords(page1.donors, page2.donors);
    const snapshot = jandjSnapshot(merged);
    expect(snapshot.vehicles.map((v) => v.vin)).toEqual([syntheticVin(1)]);
    expect(snapshot.accounting.recordsRejected).toBe(2);
    expect(() => validateJandjSnapshot(snapshot)).toThrow(/donor floor/i);
  });
});

describe("jandj durable connector and client", () => {
  test("crawls multiple pages across paused checkpoints and publishes on empty terminal page", async () => {
    const totalDonors = JANDJ_MINIMUM + 15;
    const allProducts = Array.from({ length: totalDonors }, (_, idx) =>
      buildProduct({
        id: idx + 1,
        vin: syntheticVin(idx),
        stock: String(9000 + idx),
        colorCode: "YZ",
        color: "Oxford White",
        litres: "5",
        transmission: "Manual",
      }),
    );
    const pages = new Map<number, string>([
      [1, JSON.stringify({ products: allProducts.slice(0, 120) })],
      [2, JSON.stringify({ products: allProducts.slice(120, 240) })],
      [3, JSON.stringify({ products: allProducts.slice(240) })],
      [4, JSON.stringify({ products: [] })],
    ]);

    const emittedVehicles: JandjCanonicalVehicle[] = [];
    const emittedYards: JandjYard[] = [];
    let cursor = JandjCursor.serialize(JandjCursor.initial());

    // Chunk 1: pages 1-2 -> paused
    const chunk1 = await Effect.runPromise(
      streamJandjInventoryWithRequestGate(
        {
          startCursor: JandjCursor.fromWire(cursor),
          maxPages: 2,
          readPage: (p) => Effect.succeed(pages.get(p) ?? '{"products":[]}'),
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
    cursor = JandjCursor.serialize(chunk1.cursor);
    expect(isDurableSourceCursorTerminal("jandj", cursor)).toBe(false);

    // Chunk 2: pages 3-4 -> terminal empty page triggers emission and completion
    const chunk2 = await Effect.runPromise(
      streamJandjInventoryWithRequestGate(
        {
          startCursor: JandjCursor.fromWire(cursor),
          maxPages: 2,
          readPage: (p) => Effect.succeed(pages.get(p) ?? '{"products":[]}'),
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
    expect(chunk2.pagesProcessed).toBe(2);
    expect(chunk2.count).toBe(totalDonors);
    expect(emittedVehicles).toHaveLength(totalDonors);
    expect(emittedYards).toEqual([JANDJ_YARD]);
    expect(
      isDurableSourceCursorTerminal(
        "jandj",
        JandjCursor.serialize(chunk2.cursor),
      ),
    ).toBe(true);
  });

  test("preserves checkpoint when mid-crawl page defers with HTTP 429", async () => {
    const page1 = JSON.stringify({
      products: [buildProduct({ id: 1, vin: syntheticVin(1), stock: "9901" })],
    });
    const result = await Effect.runPromise(
      streamJandjInventoryWithRequestGate(
        {
          maxPages: 5,
          readPage: (page) =>
            page === 1
              ? Effect.succeed(page1)
              : Effect.fail(
                  new ProviderNotReadyDeferred({
                    provider: "J & J Auto Wrecking",
                    detail: "products page 2 returned HTTP 429.",
                    cooldown: {
                      delayMs: 65_000,
                      doubling: true,
                      limitMs: 30 * 60_000,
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
      expect(result.cursor.donors).toHaveLength(1);
    }
  });

  test("rejects tampered cursor checksums and empty page 1 catalogs", async () => {
    const initial = JandjCursor.initial();
    expect(() =>
      JandjCursor.fromWire(
        JSON.stringify({ ...initial, checksum: "00000000" }),
      ),
    ).toThrow(/checksum changed/i);

    await expect(
      Effect.runPromise(
        streamJandjInventoryWithRequestGate(
          {
            maxPages: 2,
            readPage: () => Effect.succeed('{"products":[]}'),
            onBatch: () => Effect.void,
          },
          immediateGate,
        ),
      ),
    ).rejects.toThrow(/page 1 returned 0 products/i);
  });

  test("readJandjProductsPage sends browser Shopify headers, reads 200 JSON, defers on 429, and rejects redirects", async () => {
    const originalFetch = globalThis.fetch;
    try {
      let seenHeaders: HeadersInit | undefined;
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        seenHeaders = init?.headers;
        return new Response('{"products":[]}', {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }) as unknown as typeof fetch;

      const ok = await Effect.runPromise(
        readJandjProductsPage(1, immediateGate),
      );
      expect(ok).toBe('{"products":[]}');
      const headers = new Headers(seenHeaders);
      expect(headers.get("user-agent")).toContain("Chrome/");
      expect(headers.get("accept")).toBe("application/json");
      expect(headers.get("accept-language")).toBe("en-US,en;q=0.9");

      globalThis.fetch = (async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "60" },
        })) as unknown as typeof fetch;

      const rateLimited = await Effect.runPromise(
        Effect.either(readJandjProductsPage(2, immediateGate)),
      );
      expect(rateLimited._tag).toBe("Left");
      if (rateLimited._tag === "Left") {
        expect(rateLimited.left).toBeInstanceOf(ProviderNotReadyDeferred);
      }

      globalThis.fetch = (async () =>
        new Response("<html>redirect</html>", {
          status: 302,
          headers: { location: "https://example.com/" },
        })) as unknown as typeof fetch;

      const redirected = await Effect.runPromise(
        Effect.either(readJandjProductsPage(2, immediateGate)),
      );
      expect(redirected._tag).toBe("Left");
      if (redirected._tag === "Left") {
        expect(redirected.left).toBeInstanceOf(JandjProviderError);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
