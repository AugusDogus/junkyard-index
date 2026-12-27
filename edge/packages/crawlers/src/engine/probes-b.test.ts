import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineLimits } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  VehicleResult,
  documentedOverride,
  rosterEnrichmentAgreed,
  type CensusVehicle,
  type PageKind,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  EngineTransport,
  createChunkTransportSession,
  type TransportAdapter,
} from "./transport.ts";

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Probe Op",
    address: "100 Main St",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://probe.test/${code}`,
    phone: "555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount,
  };
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "pickers",
    vin,
    year: 2019,
    make: "HONDA",
    model: "CIVIC",
    color: "BLUE",
    stockNumber: `STK-${vin.slice(-5)}`,
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row: "1",
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

function okAdapter(body = "{}"): TransportAdapter {
  return {
    kind: "http",
    name: "ok",
    send: (req) =>
      Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body,
        bytes: Buffer.byteLength(body, "utf8"),
      }),
  };
}

describe("Second-review probes 7-11 & Rule B", () => {
  test("Probe 7: blank or duplicate stocks in AuthoritativeRosterJoin become conflicts (never match each other)", () => {
    const joined = AuthoritativeRosterJoin.join({
      yardCode: "yard-a",
      authoritativeRoster: [
        { stockNumber: "  ", year: 2020, make: "HONDA", model: "FIT", row: "fit" },
        { stockNumber: "DUP1", year: 2018, make: "FORD", model: "FOCUS", row: "f1" },
        { stockNumber: "DUP1", year: 2019, make: "FORD", model: "FUSION", row: "f2" },
      ],
      enrichmentList: [
        {
          stockNumber: "",
          vin: "1FAHP3F20GL999999",
          year: 2017,
          make: "FORD",
          model: "ESCAPE",
          enrichment: "ford",
        },
        {
          stockNumber: "DUP1",
          vin: "1FAHP3F20GL888888",
          year: 2018,
          make: "FORD",
          model: "FOCUS",
          enrichment: "dup",
        },
      ],
      merge: (r, e) => rosterEnrichmentAgreed(`${r}:${e}`),
    });

    expect(joined.agreed).toHaveLength(0);
    expect(joined.discrepancies.every((d) => d.kind === "conflict")).toBe(true);
  });

  test("Probe 8: non-empty STALE/UPDATING and over-aged cached pages trigger uncached retry", async () => {
    const yard = makeYard("yard-a", 1);
    let calls = 0;

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Probe 8 cache age & STALE test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://probe.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_p, body) => ({
        cars:
          body.body === '{"fresh":true}'
            ? [
                {
                  yardCode: yard.code,
                  identityKey: "1HGCM82633A800001",
                  row: { vin: "1HGCM82633A800001" },
                },
              ]
            : [
                {
                  yardCode: yard.code,
                  identityKey: "1HGCM82633A800999",
                  row: { vin: "1HGCM82633A800999" },
                },
              ],
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const staleAdapter: TransportAdapter = {
      kind: "http",
      name: "stale-cache",
      send: (req) => {
        calls += 1;

        if (req.headers["cache-control"] === "no-cache") {
          return Effect.succeed({
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "application/json", "cf-cache-status": "MISS", age: "0" },
            body: '{"fresh":true}',
            bytes: 14,
          });
        }

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "STALE",
            age: "86400",
          },
          body: '{"fresh":false}',
          bytes: 15,
        });
      },
    };

    const store = createInMemoryPartStore();

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-8",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", staleAdapter]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(calls).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const published: string[] = [];

      for (const ref of res.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(store, ref))) {
          published.push(e.vehicle.vin);
        }
      }

      expect(published).toEqual(["1HGCM82633A800001"]);
    }
  });

  test("Probe 9: rejects & duplicates count toward claimed total, and placeholder VINs never cause cross-yard collision", async () => {
    const yardA = makeYard("yard-a", 1);
    const yardB = makeYard("yard-b", 1);

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA, yardB] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Probe 9 test." },
      start: () => ({
        pages: [
          {
            key: "pa",
            kind: "listing",
            url: "https://probe.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "pb",
            kind: "listing",
            url: "https://probe.test/b",
            expectedMime: "application/json",
            yardCode: yardB.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page) =>
        page.yardCode === yardA.code
          ? {
              cars: [
                ...Array.from({ length: 194 }, (_, idx) => ({
                  yardCode: yardA.code,
                  identityKey: `1HGCM82633A9${String(idx).padStart(5, "0")}`,
                  row: { vin: `1HGCM82633A9${String(idx).padStart(5, "0")}` },
                })),
                {
                  yardCode: yardA.code,
                  identityKey: "dup-row",
                  row: { vin: "1HGCM82633A900000" },
                },
                ...Array.from({ length: 5 }, (_, idx) => ({
                  yardCode: yardA.code,
                  identityKey: `placeholder-a-${idx}`,
                  row: { vin: "00000000000000000" },
                })),
              ],
              claimedTotal: { scope: "yard", count: 200 },
            }
          : {
              cars: [
                {
                  yardCode: yardB.code,
                  identityKey: "1FAHP3F20GL900001",
                  row: { vin: "1FAHP3F20GL900001" },
                },
                {
                  yardCode: yardB.code,
                  identityKey: "1FAHP3F20GL900002",
                  row: { vin: "1FAHP3F20GL900002" },
                },
                {
                  yardCode: yardB.code,
                  identityKey: "1FAHP3F20GL900003",
                  row: { vin: "1FAHP3F20GL900003" },
                },
                {
                  yardCode: yardB.code,
                  identityKey: "placeholder-b",
                  row: { vin: "00000000000000000" },
                },
              ],
              claimedTotal: { scope: "yard", count: 4 },
            },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-9",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      expect(res.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))).toBe(true);
    }
  });

  test("Probe 10: closing reads preserve original page.kind instead of mutating to closing-check", async () => {
    const yard = makeYard("yard-a", 1);
    const seenKindsOnClosing: PageKind[] = [];

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://probe.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "enrich-1",
            kind: "enrichment",
            url: "https://probe.test/enrich",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, _body, ctx) => {
        if (ctx.isSecondRead) seenKindsOnClosing.push(page.kind);

        return {
          cars: [
            {
              yardCode: yard.code,
              identityKey: "1HGCM82633A101010",
              row: { vin: "1HGCM82633A101010" },
            },
          ],
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "probe-10",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);
    expect(seenKindsOnClosing).toEqual(["enrichment"]);
  });

  test("Probe 11: unresponsive adapter ignoring AbortSignal is cut off by engine deadline (never hangs)", async () => {
    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        requestTimeoutMs: documentedOverride(5_000, "Fast timeout test."),
      }),
    );

    const hangingAdapter: TransportAdapter = {
      kind: "http",
      name: "ignores-abort",
      send: () => Effect.never,
    };

    const start = 1_000_000;

    const res = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
          page: {
            key: "hang",
            kind: "listing",
            url: "https://probe.test/hang",
            expectedMime: "application/json",
          },
          limits,
          transports: { adapters: new Map([["http", hangingAdapter]]) },
          session: createChunkTransportSession(start),
          now: () => start + 179_960,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(res)).toBe(true);
  });

  test("Rule B: yard with 0 pages visited or empty unconfirmed closing read is held (never accepted)", async () => {
    const yardVisited = makeYard("yard-visited", 0);
    const yardUnvisited = makeYard("yard-unvisited", 0);
    const yardEmptyClosing = makeYard("yard-empty-closing", 0);

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yardVisited, yardUnvisited, yardEmptyClosing] },
      site: { baseUrl: "https://probe.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "p-visited",
            kind: "listing",
            url: "https://probe.test/visited",
            expectedMime: "application/json",
            yardCode: yardVisited.code,
          },
          {
            key: "p-closing-empty",
            kind: "listing",
            url: "https://probe.test/empty-closing",
            expectedMime: "application/json",
            yardCode: yardEmptyClosing.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, _body, ctx) => {
        if (page.yardCode === yardVisited.code) {
          return {
            cars: [
              {
                yardCode: yardVisited.code,
                identityKey: "1HGCM82633A777771",
                row: { vin: "1HGCM82633A777771" },
              },
            ],
          };
        }

        return ctx.isSecondRead
          ? { cars: [] }
          : {
              cars: [
                {
                  yardCode: yardEmptyClosing.code,
                  identityKey: "1FAHP3F20GL777771",
                  row: { vin: "1FAHP3F20GL777771" },
                },
                {
                  yardCode: yardEmptyClosing.code,
                  identityKey: "1FAHP3F20GL777772",
                  row: { vin: "1FAHP3F20GL777772" },
                },
              ],
            };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const res = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: "2026-12-27",
        runId: "rule-b",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res)) {
      const byCode = new Map(
        res.outcomes.map((o) => [
          VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
          o,
        ]),
      );

      const visited = byCode.get(yardVisited.code);
      const unvisited = byCode.get(yardUnvisited.code);
      const emptyClosing = byCode.get(yardEmptyClosing.code);

      expect(visited !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(visited)).toBe(true);
      expect(unvisited !== undefined && VerifiedYardOutcomes.$is("KeptYard")(unvisited)).toBe(true);
      expect(emptyClosing !== undefined && VerifiedYardOutcomes.$is("KeptYard")(emptyClosing)).toBe(
        true,
      );
    }
  });
});
