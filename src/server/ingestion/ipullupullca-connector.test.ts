import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  IPullUPullCaProviderError,
  parseIPullUPullCaCsv,
} from "./ipullupullca-client";
import {
  streamIPullUPullCaInventoryWithRequestGate,
  type IPullUPullCaCursor,
} from "./ipullupullca-connector";
import {
  transformIPullUPullCaVehicle,
  type IPullUPullCaCanonicalVehicle,
} from "./ipullupullca-transform";
import {
  IPULLUPULLCA_EXPORT_URL,
  IPULLUPULLCA_INVENTORY_URL,
  IPULLUPULLCA_YARD,
  type IPullUPullCaYard,
} from "./ipullupullca-yard-metadata";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const SAMPLE_CSV = [
  "Date Added, Year, Make, Model, VIN, Stock#, Yard, Row, Fresh Set",
  "2026-12-17,2017,MITSUBISHI,MIRAGE,ML32A5HJ1HH017387,EDM029805,Edmonton,24,Yes",
  "2026-12-16,2016,HYUNDAI,ELANTRA,KMHD25LH3GU343460,EDM029789,Edmonton,23,Yes",
  "2026-12-15,2016,HYUNDAI,ELANTRA,KMHD25LH3GU343460,EDM029700,Edmonton,18,",
  "2026-12-16,2009,HYUNDAI,TUCSON,KM8JM12B49U95075,EDM029802,Edmonton,23,Yes",
  "2026-12-16,1961,CHEVROLET,CORVAIR,056901886,EDM029803,Edmonton,84,Yes",
  "2026-12-14,2015,FORD,F150,1FTFW1EF5FFA12345,CAL001234,Calgary,12,",
  "",
].join("\n");

const noGate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

function mockCsvResponse(
  body: string,
  init: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const status = init.status ?? 200;
  const headers = new Headers({
    "content-type": init.contentType ?? "text/csv;charset=UTF-8",
    ...init.headers,
  });
  return new Response(body, { status, headers });
}

describe("ipullupullca CSV parser", () => {
  test("parses trimmed headers and rows from live export format", () => {
    const rows = Effect.runSync(parseIPullUPullCaCsv(SAMPLE_CSV));
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({
      "Date Added": "2026-12-17",
      Year: "2017",
      Make: "MITSUBISHI",
      Model: "MIRAGE",
      VIN: "ML32A5HJ1HH017387",
      "Stock#": "EDM029805",
      Yard: "Edmonton",
      Row: "24",
      "Fresh Set": "Yes",
    });
  });

  test("rejects unterminated CSV payloads", () => {
    const exit = Effect.runSyncExit(parseIPullUPullCaCsv(SAMPLE_CSV.trimEnd()));
    expect(exit._tag).toBe("Failure");
  });

  test("rejects CSV missing a required column", () => {
    const missingVin = [
      "Date Added, Year, Make, Model, Stock#, Yard, Row, Fresh Set",
      "2026-12-17,2017,MITSUBISHI,MIRAGE,EDM029805,Edmonton,24,Yes",
      "",
    ].join("\n");
    const exit = Effect.runSyncExit(parseIPullUPullCaCsv(missingVin));
    expect(exit._tag).toBe("Failure");
  });
});

describe("ipullupullca transform", () => {
  test("maps valid Edmonton vehicle into canonical Alberta record", () => {
    const rows = Effect.runSync(parseIPullUPullCaCsv(SAMPLE_CSV));
    const vehicle = transformIPullUPullCaVehicle(rows[0]!, IPULLUPULLCA_YARD);
    expect(vehicle).toEqual({
      source: "ipullupullca",
      vin: "ML32A5HJ1HH017387",
      year: 2017,
      make: "Mitsubishi",
      model: "MIRAGE",
      color: null,
      stockNumber: "EDM029805",
      imageUrl: null,
      availableDate: "2026-12-17T00:00:00.000Z",
      locationCode: "edmonton",
      locationName: "iPull-uPull - Edmonton",
      locationCity: "Edmonton",
      state: "Alberta",
      stateAbbr: "AB",
      lat: 53.5114315,
      lng: -113.3661287,
      section: null,
      row: "24",
      space: null,
      detailsUrl: IPULLUPULLCA_INVENTORY_URL,
      partsUrl: null,
      pricesUrl: IPULLUPULLCA_INVENTORY_URL,
      engine: null,
      trim: null,
      transmission: null,
    });
  });
});

describe("ipullupullca connector", () => {
  test("streams Edmonton inventory, deduplicates newest VIN, rejects bad VINs, and excludes unlisted yards", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        expect(url).toBe(IPULLUPULLCA_EXPORT_URL);
        return mockCsvResponse(SAMPLE_CSV);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const batches: IPullUPullCaCanonicalVehicle[][] = [];
    const emittedYards: IPullUPullCaYard[][] = [];

    const result = await Effect.runPromise(
      streamIPullUPullCaInventoryWithRequestGate(
        {
          startCursor: 0,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              batches.push(vehicles);
            }),
          onYards: (yards) =>
            Effect.sync(() => {
              emittedYards.push(yards);
            }),
        },
        noGate,
      ),
    );

    expect(result.source).toBe("ipullupullca");
    expect(result.status).toBe("complete");
    expect(result.cursor).toBe(1);
    expect(result.pagesProcessed).toBe(1);
    expect(result.count).toBe(3);
    expect(result.accounting).toEqual({
      recordsProcessed: 6,
      recordsExcluded: 1,
      recordsRejected: 1,
      duplicateVehicles: 1,
    });
    expect(emittedYards).toEqual([[IPULLUPULLCA_YARD]]);

    const vehicles = batches.flat();
    expect(vehicles.map((v) => v.vin)).toEqual([
      "ML32A5HJ1HH017387",
      "KMHD25LH3GU343460",
      "056901886",
    ]);
    // Duplicate VIN kept the newer 2026-12-16 stock EDM029789 (row 23), not 2026-12-15 EDM029700.
    expect(vehicles[1]?.stockNumber).toBe("EDM029789");
    expect(vehicles[1]?.row).toBe("23");
  });

  test("returns empty complete result immediately when cursor is already 1", async () => {
    let fetchCalls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        fetchCalls++;
        return mockCsvResponse(SAMPLE_CSV);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const result = await Effect.runPromise(
      streamIPullUPullCaInventoryWithRequestGate(
        {
          startCursor: 1 as IPullUPullCaCursor,
          onBatch: () => Effect.void,
        },
        noGate,
      ),
    );

    expect(fetchCalls).toBe(0);
    expect(result.status).toBe("complete");
    expect(result.cursor).toBe(1);
    expect(result.count).toBe(0);
    expect(result.pagesProcessed).toBe(0);
  });

  test("fails closed on non-CSV response without emitting batches", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        mockCsvResponse("<html>error</html>", {
          status: 200,
          contentType: "text/html",
        }),
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    let batchCalls = 0;
    const exit = await Effect.runPromiseExit(
      streamIPullUPullCaInventoryWithRequestGate(
        {
          startCursor: 0,
          onBatch: () =>
            Effect.sync(() => {
              batchCalls++;
            }),
        },
        noGate,
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(batchCalls).toBe(0);
    if (exit._tag === "Failure" && exit.cause._tag === "Fail") {
      expect(exit.cause.error).toBeInstanceOf(IPullUPullCaProviderError);
    }
  });
});
