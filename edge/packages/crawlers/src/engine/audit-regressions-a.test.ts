import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineLimits } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  VehicleResult,
  type CensusVehicle,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  EngineTransport,
  createChunkTransportSession,
  createHttpTransportAdapter,
  type TransportAdapter,
} from "./transport.ts";

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Test Op",
    address: "100 Main St",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://example.test/${code}`,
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
    name: "ok-adapter",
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

describe("Audit regressions A & C (#1-#8, #14-#15)", () => {
  test("#1 unreadable slice with 0 prior matches and advertisedCount=40 holds the yard", async () => {
    const yard = makeYard("yard-a", 1);

    const definition: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "urgiis",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://example.test", platform: "urgiis", transport: "http" },
      pagination: { kind: "none", reason: "Regression test for unreadable slice." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://example.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: 60 }, (_, idx) => ({
          yardCode: yard.code,
          identityKey: `1HGCM82633A${String(100000 + idx)}`,
          row: { vin: `1HGCM82633A${String(100000 + idx)}` },
        })),
        unreadable: {
          yardCode: yard.code,
          sliceKey: "honda",
          reason: "HTTP 503 on honda slice",
          advertisedCount: 40,
        },
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "reg-1",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yard.code, 100]]),
          priorVehiclesByYardSlice: new Map([[`${yard.code}::UNMATCHED`, []]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(result)) {
      const outcome = result.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-slice-unmatched-prior");
      }
    }
  });

  test("#2 transport fails on 404, cross-host redirect, wrong MIME, and strips auth headers on allowed cross-host redirect", async () => {
    const limits = await Effect.runPromise(EngineLimits.resolve());
    const site = { baseUrl: "https://origin.test", platform: "test", transport: "http" as const };

    const page = {
      key: "p1",
      kind: "listing" as const,
      url: "https://origin.test/inventory",
      expectedMime: "application/json" as const,
    };

    const exit404 = await Effect.runPromiseExit(
      EngineTransport.executePage({
        site,
        page,
        limits,
        transports: {
          adapters: new Map([
            [
              "http",
              {
                kind: "http",
                name: "404",
                send: (req) =>
                  Effect.succeed({
                    status: 404,
                    finalUrl: req.url,
                    headers: { "content-type": "application/json" },
                    body: "{}",
                    bytes: 2,
                  }),
              },
            ],
          ]),
        },
        session: createChunkTransportSession(1_000),
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(exit404._tag).toBe("Failure");

    const exitCrossHost = await Effect.runPromiseExit(
      EngineTransport.executePage({
        site,
        page,
        limits,
        transports: {
          adapters: new Map([
            [
              "http",
              {
                kind: "http",
                name: "cross-host",
                send: () =>
                  Effect.succeed({
                    status: 200,
                    finalUrl: "https://parked.evil/landing",
                    headers: { "content-type": "application/json" },
                    body: "{}",
                    bytes: 2,
                  }),
              },
            ],
          ]),
        },
        session: createChunkTransportSession(1_000),
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(exitCrossHost._tag).toBe("Failure");

    const exitWrongMime = await Effect.runPromiseExit(
      EngineTransport.executePage({
        site,
        page,
        limits,
        transports: {
          adapters: new Map([
            [
              "http",
              {
                kind: "http",
                name: "wrong-mime",
                send: (req) =>
                  Effect.succeed({
                    status: 200,
                    finalUrl: req.url,
                    headers: { "content-type": "text/html" },
                    body: "<html/>",
                    bytes: 7,
                  }),
              },
            ],
          ]),
        },
        session: createChunkTransportSession(1_000),
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(exitWrongMime._tag).toBe("Failure");

    // Allowed cross-host redirect strips authorization, x-api-key, cookie
    const seenHopHeaders: Headers[] = [];

    const redirectFetch = async (target: string | URL, init?: RequestInit) => {
      seenHopHeaders.push(new Headers(init?.headers));
      const url = target instanceof URL ? target.href : target;

      if (url.startsWith("https://origin.test")) {
        return new Response("", {
          status: 302,
          headers: { location: "https://cdn.other.test/data.json" },
        });
      }

      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const allowedResult = await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: {
          ...page,
          allowCrossHostRedirect: true,
          extraHeaders: {
            authorization: "Bearer secret",
            "x-api-key": "top-secret",
            cookie: "sid=123",
          },
        },
        limits,
        transports: { adapters: new Map([["http", createHttpTransportAdapter(redirectFetch)]]) },
        session: createChunkTransportSession(1_000),
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(allowedResult.finalUrl).toBe("https://cdn.other.test/data.json");
    expect(seenHopHeaders[1]?.get("authorization")).toBeNull();
    expect(seenHopHeaders[1]?.get("x-api-key")).toBeNull();
    expect(seenHopHeaders[1]?.get("cookie")).toBeNull();
  });

  test("#3 claimed total mismatch holds yard across all modes; #4 bookends catches 50->1; #5 unscoped cached empty holds all yards", async () => {
    const yard = makeYard("yard-a", 1);

    for (const pagination of [
      { kind: "none" as const, reason: "Dynamic API check" },
      { kind: "single-response" as const, verifiesCompleteTotal: true },
      { kind: "paged-list" as const, closingScope: "full-yard" as const },
    ]) {
      const def: SourceDefinition<{ readonly vin: string }, undefined> = {
        source: "bigd",
        yards: { kind: "static", yards: [yard] },
        site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
        pagination,
        start: () => ({
          pages: [
            {
              key: "p1",
              kind: "listing",
              url: "https://example.test/p1",
              expectedMime: "application/json",
              yardCode: yard.code,
            },
          ],
          initialState: undefined,
        }),
        read: () => ({
          cars: Array.from({ length: 50 }, (_, idx) => ({
            yardCode: yard.code,
            identityKey: `1HGCM82633A${String(200000 + idx)}`,
            row: { vin: `1HGCM82633A${String(200000 + idx)}` },
          })),
          claimedTotal: { scope: "yard", count: 100 },
        }),
        toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
      };

      const res = await Effect.runPromise(
        runEngineChunk({
          definition: def,
          day: "2026-12-27",
          runId: `reg-3-${pagination.kind}`,
          cursor: null,
          partStore: createInMemoryPartStore(),
          transports: { adapters: new Map([["http", okAdapter()]]) },
          now: () => 1_700_000_000_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res)).toBe(false);
    }

    // #4 bookends 50 -> 1 fails with second-read-drift
    const bookendDef: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "northwest",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "bookends" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://example.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
            secondRead: "bookend",
          },
        ],
        initialState: undefined,
      }),
      read: (_page, _body, ctx) => ({
        cars: Array.from({ length: ctx.isSecondRead ? 1 : 50 }, (_, idx) => ({
          yardCode: yard.code,
          identityKey: `1HGCM82633A${String(300000 + idx)}`,
          row: { vin: `1HGCM82633A${String(300000 + idx)}` },
        })),
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const bookendRes = await Effect.runPromise(
      runEngineChunk({
        definition: bookendDef,
        day: "2026-12-27",
        runId: "reg-4",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(bookendRes)).toBe(true);

    // #5 unscoped cached empty page holds all yards
    const yardB = makeYard("yard-b", 0);

    const unscopedDef: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [makeYard("yard-a", 0), yardB] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Unscoped cached empty test." },
      start: () => ({
        pages: [
          {
            key: "all-yards",
            kind: "listing",
            url: "https://example.test/all",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: () => ({ cars: [] }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const cachedAdapter: TransportAdapter = {
      kind: "http",
      name: "cached-empty",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json", "cf-cache-status": "HIT", age: "60" },
          body: "[]",
          bytes: 2,
        }),
    };

    const unscopedRes = await Effect.runPromise(
      runEngineChunk({
        definition: unscopedDef,
        day: "2026-12-27",
        runId: "reg-5",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", cachedAdapter]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(unscopedRes)).toBe(true);
  });

  test("#6 cross-yard VIN blocked & kept-yard cars excluded from parts; #7 resume after Failed retries failed page; #14 enrichment closing read; #15 multi Set-Cookie", async () => {
    const yardA = makeYard("yard-a", 1);
    const yardB = makeYard("yard-b", 1);
    const yardC = makeYard("yard-c", 1);
    const store6 = createInMemoryPartStore();

    // yard-a & yard-b share duplicate VIN (both held!); yard-c is healthy -> final vehicleParts contains ONLY yard-c!
    const def6: SourceDefinition<
      { readonly vin: string; readonly wrongCode?: boolean },
      undefined
    > = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA, yardB, yardC] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Cross-yard VIN isolation test." },
      start: () => ({
        pages: [
          {
            key: "p-a",
            kind: "listing",
            url: "https://example.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "p-b",
            kind: "listing",
            url: "https://example.test/b",
            expectedMime: "application/json",
            yardCode: yardB.code,
          },
          {
            key: "p-c",
            kind: "listing",
            url: "https://example.test/c",
            expectedMime: "application/json",
            yardCode: yardC.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page) =>
        page.yardCode === yardC.code
          ? {
              cars: [
                {
                  yardCode: yardC.code,
                  identityKey: "1HGCM82633A900099",
                  row: { vin: "1HGCM82633A900099" },
                },
              ],
            }
          : {
              cars: [
                {
                  yardCode: page.yardCode ?? yardA.code,
                  identityKey: "1HGCM82633A900001",
                  row: { vin: "1HGCM82633A900001" },
                },
                {
                  yardCode: page.yardCode ?? yardA.code,
                  identityKey: "1HGCM82633A900002",
                  row: { vin: "1HGCM82633A900002", wrongCode: true },
                },
              ],
            },
      toVehicle: (row, y) =>
        VehicleResult.accepted(
          makeVehicle(row.vin, y, row.wrongCode ? { locationCode: "wrong-yard" } : undefined),
        ),
    };

    const res6 = await Effect.runPromise(
      runEngineChunk({
        definition: def6,
        day: "2026-12-27",
        runId: "reg-6",
        cursor: null,
        partStore: store6,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res6)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res6)) {
      const published = [];

      for (const ref of res6.vehicleParts) {
        for (const e of await Effect.runPromise(EngineProgress.readVehiclePart(store6, ref))) {
          published.push(e.vehicle);
        }
      }

      // Only yard-c car in published parts; ZERO kept-yard cars!
      expect(published.map((v) => v.locationCode)).toEqual(["yard-c"]);
    }

    // #7 resuming after Failed never skips the failed page
    let failFirst = true;
    const store7 = createInMemoryPartStore();

    const def7: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Resume after Failed test." },
      start: () => ({
        pages: [
          {
            key: "dir-page",
            kind: "directory",
            url: "https://example.test/dir",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Transient parse crash");
        }

        return {
          cars: [
            {
              yardCode: yardA.code,
              identityKey: "1HGCM82633A777777",
              row: { vin: "1HGCM82633A777777" },
            },
          ],
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const failedRun = await Effect.runPromise(
      runEngineChunk({
        definition: def7,
        day: "2026-12-27",
        runId: "reg-7",
        cursor: null,
        partStore: store7,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(failedRun)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(failedRun) && failedRun.cursor !== null) {
      const resumed7 = await Effect.runPromise(
        runEngineChunk({
          definition: def7,
          day: "2026-12-27",
          runId: "reg-7",
          cursor: failedRun.cursor,
          partStore: store7,
          transports: { adapters: new Map([["http", okAdapter()]]) },
          now: () => 1_700_000_010_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(resumed7)).toBe(true);

      if (ChunkRunOutcome.$is("Complete")(resumed7)) {
        expect(resumed7.counts.accepted).toBe(1);
      }
    }

    // #14 enrichment pages receive closing reads (e.g. pickers)
    let sawEnrichmentSecondRead = false;

    const def14: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://example.test", platform: "vinplus", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "enrich-1",
            kind: "enrichment",
            url: "https://example.test/enrich",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, _body, ctx) => {
        if (ctx.isSecondRead) sawEnrichmentSecondRead = true;

        return {
          cars: [
            {
              yardCode: yardA.code,
              identityKey: "1HGCM82633A140001",
              row: { vin: "1HGCM82633A140001" },
            },
          ],
        };
      },
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const res14 = await Effect.runPromise(
      runEngineChunk({
        definition: def14,
        day: "2026-12-27",
        runId: "reg-14",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res14)).toBe(true);
    expect(sawEnrichmentSecondRead).toBe(true);

    // #15 multiple Set-Cookie headers all survive via getSetCookie()
    const multiCookieFetch = async () => {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");

      return new Response("{}", { status: 200, headers });
    };

    const limits = await Effect.runPromise(EngineLimits.resolve());
    const session = createChunkTransportSession(1_000);

    await Effect.runPromise(
      EngineTransport.executePage({
        site: { baseUrl: "https://origin.test", platform: "test", transport: "http" },
        page: {
          key: "init",
          kind: "listing",
          url: "https://origin.test/init",
          expectedMime: "application/json",
        },
        limits,
        transports: { adapters: new Map([["http", createHttpTransportAdapter(multiCookieFetch)]]) },
        session,
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    const cookieHeader = session.cookieJar.headerFor("https://origin.test/next");
    expect(cookieHeader).toContain("a=1");
    expect(cookieHeader).toContain("b=2");
  });
});
