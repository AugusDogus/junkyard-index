import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay, SourceDefinition } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { UPULLITDAVIE_SOURCE, type UpullitDavieRow } from "./upullitdavie.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://upullitdavie.com";

const TEST_SOURCE: SourceDefinition<
  UpullitDavieRow,
  ReturnType<typeof UPULLITDAVIE_SOURCE.start>["initialState"]
> = {
  ...UPULLITDAVIE_SOURCE,
  yards: {
    kind: "static",
    yards:
      UPULLITDAVIE_SOURCE.yards.kind === "static"
        ? UPULLITDAVIE_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

function makeEntry(
  url: string,
  bodyText: string,
  opts?: { readonly status?: number; readonly contentType?: string },
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "upullitdavie",
      day: DAY,
      runId: "upullitdavie-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: opts?.status ?? 200,
        finalUrl: url,
        headers: { "content-type": opts?.contentType ?? "application/json; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function makeVehicle(overrides: Partial<UpullitDavieRow> = {}): UpullitDavieRow {
  return {
    id: "veh-1",
    stockNumber: "UPI32717",
    vin: "JT4TN14D8T0022608",
    year: 1996,
    make: "TOYOTA",
    model: "T100",
    trim: "SR5",
    color: "Black",
    engine: "3.4L",
    transmission: "Automatic",
    dateArrived: "2026-12-28T14:12:58.027Z",
    row: "85",
    space: "1",
    imageUrl: "https://upullitdavie.com/wp-content/uploads/photos/carbuy/JT4TN14D8T0022608-01.webp",
    ...overrides,
  };
}

describe("U Pull It Davie source module", () => {
  test("configures browser transport, /inventory bootstrap, production floor, and vin-or-yard-id", () => {
    expect(UPULLITDAVIE_SOURCE.site.transport).toBe("browser");
    expect(UPULLITDAVIE_SOURCE.site.sessionBootstrap).toEqual({
      url: `${ORIGIN}/inventory`,
      acceptStatuses: [200],
    });
    expect(UPULLITDAVIE_SOURCE.identityMode).toBe("vin-or-yard-id");
    expect(UPULLITDAVIE_SOURCE.yards.kind).toBe("static");

    if (UPULLITDAVIE_SOURCE.yards.kind === "static") {
      expect(UPULLITDAVIE_SOURCE.yards.yards[0]?.code).toBe("UPULLIT-DAVIE");
      expect(UPULLITDAVIE_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(250);
    }
  });

  test("crawls multi-page JSON inventory and preserves non-canonical VINs via stockNumber", async () => {
    const page1 = JSON.stringify({
      vehicles: [
        makeVehicle({ id: "v1", vin: "JT4TN14D8T0022608", stockNumber: "UPI32717" }),
        makeVehicle({
          id: "v2",
          vin: "JH4CU2F63BCO13768",
          stockNumber: "UPI31813",
          year: 2011,
          make: "ACURA",
          model: "TSX",
        }),
      ],
      totalCount: 3,
      page: 1,
      pageSize: 2,
      totalPages: 2,
    });

    const page2 = JSON.stringify({
      vehicles: [
        makeVehicle({
          id: "v3",
          vin: "UNIDENTIFY1208261",
          stockNumber: "UPI32042",
          year: 2018,
          make: "TOYOTA",
          model: "SIENNA",
        }),
      ],
      totalCount: 3,
      page: 2,
      pageSize: 2,
      totalPages: 2,
    });

    const recording: RecordedRun = {
      source: "upullitdavie",
      day: DAY,
      runId: "upullitdavie-unit",
      pages: [
        makeEntry(`${ORIGIN}/inventory`, "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        makeEntry(`${ORIGIN}/api/inventory/search?page=1`, page1),
        makeEntry(`${ORIGIN}/api/inventory/search?page=2`, page2),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: TEST_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    expect(result.vehicles).toHaveLength(3);

    const byStock = new Map(result.vehicles.map((v) => [v.vehicle.stockNumber, v.vehicle]));
    const toyota = byStock.get("UPI32717");
    const acura = byStock.get("UPI31813");
    const sienna = byStock.get("UPI32042");

    expect(toyota?.vin).toBe("JT4TN14D8T0022608");
    expect(toyota?.make).toBe("Toyota");
    expect(toyota?.detailsUrl).toBe(`${ORIGIN}/inventory?q=JT4TN14D8T0022608`);
    expect(toyota?.partsUrl).toBe(`${ORIGIN}/parts`);
    expect(toyota?.pricesUrl).toBe(`${ORIGIN}/prices`);
    expect(acura?.vin).toBe("~nv1:upullitdavie:UPULLIT-DAVIE:UPI31813:g1");
    expect(acura?.detailsUrl).toBe(`${ORIGIN}/inventory?q=JH4CU2F63BCO13768`);
    expect(sienna?.vin).toBe("~nv1:upullitdavie:UPULLIT-DAVIE:UPI32042:g1");
  });

  test("retries transient HTTP 500 responses on search pages before completing", async () => {
    const page1 = JSON.stringify({
      vehicles: [makeVehicle()],
      totalCount: 1,
      page: 1,
      pageSize: 12,
      totalPages: 1,
    });

    const recording: RecordedRun = {
      source: "upullitdavie",
      day: DAY,
      runId: "upullitdavie-500",
      pages: [
        makeEntry(`${ORIGIN}/inventory`, "<html><body>ok</body></html>", {
          contentType: "text/html",
        }),
        makeEntry(`${ORIGIN}/api/inventory/search?page=1`, "upstream error", {
          status: 500,
          contentType: "text/plain",
        }),
        makeEntry(`${ORIGIN}/api/inventory/search?page=1`, page1),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: TEST_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(1);
    expect(result.requestsServed).toBe(3);
  });

  test("subtracts duplicate VINs from claimedTotal so departed priors are not kept", async () => {
    const page1 = JSON.stringify({
      vehicles: [
        makeVehicle({ id: "v1", vin: "JT4TN14D8T0022608", stockNumber: "UPI32717" }),
        makeVehicle({
          id: "v2",
          vin: "19UUA5643XA016706",
          stockNumber: "UPI31261",
          year: 1999,
          make: "ACURA",
          model: "TL",
        }),
      ],
      totalCount: 3,
      page: 1,
      pageSize: 2,
      totalPages: 2,
    });

    const page2 = JSON.stringify({
      vehicles: [
        // Duplicate VIN already seen on page 1
        makeVehicle({ id: "v3", vin: "JT4TN14D8T0022608", stockNumber: "UPI32717" }),
      ],
      totalCount: 3,
      page: 2,
      pageSize: 2,
      totalPages: 2,
    });

    const departedPrior = {
      source: "upullitdavie" as const,
      vin: "19UUA56622A056687",
      year: 2002,
      make: "Acura",
      model: "TL",
      color: "Silver",
      stockNumber: "UPI99999",
      imageUrl: null,
      availableDate: null,
      locationCode: "UPULLIT-DAVIE",
      locationName: "U Pull It Davie",
      locationCity: "Davie",
      state: "Florida",
      stateAbbr: "FL",
      lat: 26.0696,
      lng: -80.2437,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}/inventory?q=19UUA56622A056687`,
      partsUrl: `${ORIGIN}/parts`,
      pricesUrl: `${ORIGIN}/prices`,
      engine: null,
      trim: null,
      transmission: null,
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: {
          source: "upullitdavie",
          day: DAY,
          runId: "upullitdavie-dup-claimed",
          pages: [
            makeEntry(`${ORIGIN}/inventory`, "<html><body>ok</body></html>", {
              contentType: "text/html",
            }),
            makeEntry(`${ORIGIN}/api/inventory/search?page=1`, page1),
            makeEntry(`${ORIGIN}/api/inventory/search?page=2`, page2),
          ],
        },
        priorState: {
          priorCountsByYard: new Map([["UPULLIT-DAVIE", 1]]),
          priorVehiclesByYard: new Map([["UPULLIT-DAVIE", [departedPrior]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(2);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toHaveLength(0);
      }
    }
  });

  test("fails closed on pagination drift, wrong page number, truncated page, or empty catalog", async () => {
    const cases: readonly {
      readonly name: string;
      readonly pages: readonly RecordedPageEntry[];
    }[] = [
      {
        name: "empty catalog (totalCount=0)",
        pages: [
          makeEntry(`${ORIGIN}/inventory`, "<html></html>", { contentType: "text/html" }),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=1`,
            JSON.stringify({ vehicles: [], totalCount: 0, page: 1, pageSize: 12, totalPages: 1 }),
          ),
        ],
      },
      {
        name: "inconsistent totalPages metadata",
        pages: [
          makeEntry(`${ORIGIN}/inventory`, "<html></html>", { contentType: "text/html" }),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=1`,
            JSON.stringify({
              vehicles: [makeVehicle()],
              totalCount: 1,
              page: 1,
              pageSize: 12,
              totalPages: 2,
            }),
          ),
        ],
      },
      {
        name: "mid-crawl totalCount drift on page 2",
        pages: [
          makeEntry(`${ORIGIN}/inventory`, "<html></html>", { contentType: "text/html" }),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=1`,
            JSON.stringify({
              vehicles: [makeVehicle()],
              totalCount: 2,
              page: 1,
              pageSize: 1,
              totalPages: 2,
            }),
          ),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=2`,
            JSON.stringify({
              vehicles: [makeVehicle({ id: "v2", vin: "19UUA5643XA016706" })],
              totalCount: 3,
              page: 2,
              pageSize: 1,
              totalPages: 3,
            }),
          ),
        ],
      },
      {
        name: "truncated vehicles array on page 2",
        pages: [
          makeEntry(`${ORIGIN}/inventory`, "<html></html>", { contentType: "text/html" }),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=1`,
            JSON.stringify({
              vehicles: [makeVehicle()],
              totalCount: 2,
              page: 1,
              pageSize: 1,
              totalPages: 2,
            }),
          ),
          makeEntry(
            `${ORIGIN}/api/inventory/search?page=2`,
            JSON.stringify({
              vehicles: [],
              totalCount: 2,
              page: 2,
              pageSize: 1,
              totalPages: 2,
            }),
          ),
        ],
      },
      {
        name: "malformed JSON body",
        pages: [
          makeEntry(`${ORIGIN}/inventory`, "<html></html>", { contentType: "text/html" }),
          makeEntry(`${ORIGIN}/api/inventory/search?page=1`, "{not-json"),
        ],
      },
    ];

    for (const c of cases) {
      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          recording: { source: "upullitdavie", day: DAY, runId: c.name, pages: c.pages },
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome), c.name).toBe(true);
      expect(result.vehicles, c.name).toHaveLength(0);

      if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) continue;

      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome), c.name).toBe(
        true,
      );
    }
  });
});
