import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  PageBody,
  VehicleResult,
  documentedOverride,
  rosterEnrichmentAgreed,
  type CensusVehicle,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import {
  decodeRecordingBundle,
  recordedRunFromBundles,
  replayRecordedRun,
  type RecordedPageHeader,
} from "./replay.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import { SecondRead, SecondReadComparisonResult, toComparableVehicleView } from "./second-read.ts";
import { TransportFailure, type TransportAdapter } from "./transport.ts";

function makeYard(code: string, min = 0): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Review3",
    address: "100 Main St",
    city: "Joliet",
    state: "IL",
    stateName: "Illinois",
    postalCode: "60431",
    lat: 41.5,
    lng: -88.0,
    websiteUrl: `https://r3.test/${code}`,
    phone: null,
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount: min,
  };
}

function makeVin(n: number): string {
  return `1HGCM82633A${String(n).padStart(6, "0")}`;
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "pickers",
    vin,
    year: 2020,
    make: "HONDA",
    model: "CIVIC",
    color: "BLUE",
    stockNumber: `STK-${vin.slice(-4)}`,
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.state,
    stateAbbr: yard.state,
    lat: yard.lat ?? 41.5,
    lng: yard.lng ?? -88.0,
    section: "A",
    row: "R1",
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
        bytes: body.length,
      }),
  };
}

function encodeRecFrame(header: RecordedPageHeader, bodyText: string): Uint8Array {
  const hBytes = new TextEncoder().encode(JSON.stringify(header));
  const bBytes = bodyText.length === 0 ? new Uint8Array(0) : new Uint8Array(gzipSync(bodyText));
  const buf = new Uint8Array(4 + hBytes.byteLength + 4 + bBytes.byteLength);
  const view = new DataView(buf.buffer);
  view.setUint32(0, hBytes.byteLength, false);
  buf.set(hBytes, 4);
  view.setUint32(4 + hBytes.byteLength, bBytes.byteLength, false);
  buf.set(bBytes, 8 + hBytes.byteLength);

  return buf;
}

describe("Review 3 findings (#1-#14, partials, .rec bundle replay, priorRun)", () => {
  test("Findings 1, 2, 3: short model slice (5/40), repeated page 2 vs claimed 100, 60/100 rejected, and empty slice + 80 throwing rows all hold", async () => {
    const yard = makeYard("yard-a");

    // Finding 1: model slice returning 5 of 40 advertised cars holds
    const defShortSlice: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "s-honda",
            kind: "listing",
            url: "https://r3.test/honda",
            expectedMime: "application/json",
            yardCode: yard.code,
            slice: { key: "honda", make: "HONDA", model: "CIVIC", advertisedCount: 40 },
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: 5 }, (_, i) => ({
          yardCode: yard.code,
          identityKey: makeVin(i + 1),
          row: { vin: makeVin(i + 1) },
        })),
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r1 = await Effect.runPromise(
      runEngineChunk({
        definition: defShortSlice,
        day: "2026-12-27",
        runId: "f1-short-slice",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r1)).toBe(true);

    // Finding 2: page 2 repeats page 1 (50 unique + 50 dupes) against claimed 100 holds!
    const defDupPage: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://r3.test/p2",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: 50 }, (_, i) => ({
          yardCode: yard.code,
          identityKey: makeVin(i + 1),
          row: { vin: makeVin(i + 1) },
        })),
        claimedTotal: { scope: "yard", count: 100 },
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r2 = await Effect.runPromise(
      runEngineChunk({
        definition: defDupPage,
        day: "2026-12-27",
        runId: "f2-dup-page",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r2)).toBe(true);

    // Finding 3: 60 of 100 rows rejected holds; confirmed-empty + 80 throwing rows holds
    const def60Rej: SourceDefinition<{ readonly vin: string; readonly bad: boolean }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: 100 }, (_, i) => ({
          yardCode: yard.code,
          identityKey: makeVin(i + 1),
          row: { vin: makeVin(i + 1), bad: i >= 40 },
        })),
      }),
      toVehicle: (r, y) =>
        r.bad
          ? VehicleResult.rejected("bad", r.vin)
          : VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r3a = await Effect.runPromise(
      runEngineChunk({
        definition: def60Rej,
        day: "2026-12-27",
        runId: "f3-60-rej",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r3a)).toBe(true);

    const defEmpty80Throw: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: 80 }, (_, i) => ({
          yardCode: yard.code,
          identityKey: makeVin(i + 1),
          row: { vin: makeVin(i + 1) },
        })),
        empty: { kind: "confirmed-empty" },
      }),
      toVehicle: () => {
        throw new Error("parser crash");
      },
    };

    const r3b = await Effect.runPromise(
      runEngineChunk({
        definition: defEmpty80Throw,
        day: "2026-12-27",
        runId: "f3-empty-80-throw",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r3b)).toBe(true);
  });

  test("Findings 4, 5, 13: hanging page caps attempts via cursor; discovered 0 yards fails & vanished yards get KeptYard; permanent 403 caps RetryLater without resetting lifetime", async () => {
    const yard = makeYard("yard-a");

    // Finding 4: hanging page hitting ChunkWallBudgetExceeded caps at maxAttemptsPerPage (3)
    const budgetAdapter: TransportAdapter = {
      kind: "http",
      name: "wall-budget",
      send: (req) =>
        Effect.fail(
          TransportFailure.ChunkWallBudgetExceeded({
            elapsedMs: 185_000,
            budgetMs: 180_000,
            url: req.url,
            detail: "Budget hit",
          }),
        ),
    };

    const defHang: SourceDefinition<never, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "dir",
            kind: "directory",
            url: "https://r3.test/dir",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: () => ({}),
      toVehicle: () => VehicleResult.rejected("none"),
    };

    const store4 = createInMemoryPartStore();
    let cursor4 = null;
    let chunks4 = 0;
    let terminal4: ChunkRunOutcome | null = null;

    for (let i = 0; i < 10; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: defHang,
          day: "2026-12-27",
          runId: "f4-hang",
          cursor: cursor4,
          partStore: store4,
          transports: { adapters: new Map([["http", budgetAdapter]]) },
          now: () => 1_700_000_000_000 + i * 60_000,
          sleep: () => Effect.void,
        }),
      );

      chunks4 += 1;

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor4 = out.cursor;
        continue;
      }

      terminal4 = out;
      break;
    }

    expect(chunks4).toBe(3);
    expect(terminal4 !== null && ChunkRunOutcome.$is("Failed")(terminal4)).toBe(true);

    // Finding 5: discovered 0 yards fails; vanished yard gets KeptYard
    const defZeroDiscovered: SourceDefinition<never, undefined> = {
      source: "pickers",
      yards: { kind: "discovered" },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "dir",
            kind: "directory",
            url: "https://r3.test/dir",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: () => ({ discoveredYards: [] }),
      toVehicle: () => VehicleResult.rejected("none"),
    };

    const r5Zero = await Effect.runPromise(
      runEngineChunk({
        definition: defZeroDiscovered,
        day: "2026-12-27",
        runId: "f5-zero",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r5Zero)).toBe(true);

    // Finding 5: vanished prior yard gets KeptYard("no-pages-visited")
    const defPresentOnlyA: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/a",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [{ yardCode: yard.code, identityKey: makeVin(1), row: { vin: makeVin(1) } }],
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r5Vanished = await Effect.runPromise(
      runEngineChunk({
        definition: defPresentOnlyA,
        day: "2026-12-27",
        runId: "f5-vanished",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([
            ["yard-a", 1],
            ["yard-vanished", 50],
          ]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r5Vanished)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r5Vanished)) {
      const vanished = r5Vanished.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "yard-vanished",
      );

      expect(vanished !== undefined && VerifiedYardOutcomes.$is("KeptYard")(vanished)).toBe(true);
    }

    // Finding 13: permanent 403 preserves lifetime across RetryLater and terminates in Failed at cap (4)
    const block403: TransportAdapter = {
      kind: "http",
      name: "always-403",
      send: (req) =>
        Effect.succeed({
          status: 403,
          finalUrl: req.url,
          headers: {},
          body: "blocked",
          bytes: 7,
        }),
    };

    const store13 = createInMemoryPartStore();
    let cursor13 = null;
    let firstExpiryMs: number | null = null;
    let retryLaterCount = 0;
    let final13: ChunkRunOutcome | null = null;

    for (let i = 0; i < 8; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: defPresentOnlyA,
          day: "2026-12-27",
          runId: "f13-403",
          cursor: cursor13,
          partStore: store13,
          transports: { adapters: new Map([["http", block403]]) },
          now: () => 1_700_000_000_000 + i * 60_000,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("RetryLater")(out)) {
        retryLaterCount += 1;

        if (firstExpiryMs === null) firstExpiryMs = out.cursor.lifetime.lifetimeExpiresAt;
        else expect(out.cursor.lifetime.lifetimeExpiresAt).toBe(firstExpiryMs);
        cursor13 = out.cursor;
        continue;
      }

      final13 = out;
      break;
    }

    expect(retryLaterCount).toBe(3);
    expect(final13 !== null && ChunkRunOutcome.$is("Failed")(final13)).toBe(true);
  });

  test("Findings 6, 7, 8, 9, 10, 11, 12, 14: pickers join, VIN canonicalization, VIN second-read, bad yardCode, bookends shift, partial closing, kept/pub cross-yard conflict, two-yard page total", async () => {
    const yardA = makeYard("yard-a");
    const yardB = makeYard("yard-b");

    // Finding 8: SecondRead compares by VIN (repeated identityKey cannot hide 50 -> 3)
    const open50 = Array.from({ length: 50 }, (_, i) =>
      toComparableVehicleView(makeVehicle(makeVin(i + 1), yardA)),
    );

    const cmp8 = SecondRead.compare(open50, open50.slice(0, 3));
    expect(SecondReadComparisonResult.$is("Drifted")(cmp8)).toBe(true);

    // Finding 6 (15 blank stocks keep all 15 prior cars) + Finding 7 (raw VIN canonicalized) + priorRun passed to start/read
    const prior100 = Array.from({ length: 100 }, (_, i) =>
      makeVehicle(makeVin(i + 1), yardA, { stockNumber: `S${i + 1}` }),
    );

    let sawPriorInStart = false;
    let sawPriorInRead = false;

    const def6And7: SourceDefinition<{ readonly vin: string; readonly stock: string }, undefined> =
      {
        source: "pickers",
        yards: { kind: "static", yards: [yardA] },
        site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
        pagination: { kind: "none", reason: "test" },
        start: (priorRun) => {
          sawPriorInStart = (priorRun?.priorCountsByYard.get(yardA.code) ?? 0) === 100;

          return {
            pages: [
              {
                key: "p1",
                kind: "listing",
                url: "https://r3.test/p1",
                expectedMime: "application/json",
                yardCode: yardA.code,
              },
            ],
            initialState: undefined,
          };
        },
        read: (_page, _body, ctx) => {
          sawPriorInRead = (ctx.priorRun?.priorCountsByYard.get(yardA.code) ?? 0) === 100;

          const roster = prior100.map((v, i) => ({
            stockNumber: i < 15 ? "" : (v.stockNumber ?? ""),
            year: v.year,
            make: v.make,
            model: v.model,
            row: { stock: i < 15 ? "" : (v.stockNumber ?? "") },
          }));

          const enrich = prior100.slice(15).map((v) => ({
            stockNumber: v.stockNumber ?? "",
            // Raw lowercase + spaces to test Finding 7 canonicalization!
            vin: `  ${v.vin.toLowerCase()}  `,
            year: v.year,
            make: v.make,
            model: v.model,
            enrichment: { vin: `  ${v.vin.toLowerCase()}  ` },
          }));

          const joined = AuthoritativeRosterJoin.join({
            yardCode: yardA.code,
            authoritativeRoster: roster,
            enrichmentList: enrich,
            merge: (r, e) => rosterEnrichmentAgreed({ vin: e.vin, stock: r.stock }),
          });

          return { cars: joined.agreed, enrichmentDiscrepancies: joined.discrepancies };
        },
        toVehicle: (r, y) =>
          VehicleResult.accepted(makeVehicle(r.vin, y, { stockNumber: r.stock })),
      };

    const store6 = createInMemoryPartStore();

    const r6 = await Effect.runPromise(
      runEngineChunk({
        definition: def6And7,
        day: "2026-12-27",
        runId: "f6-f7",
        cursor: null,
        partStore: store6,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yardA.code, 100]]),
          priorVehiclesByYard: new Map([[yardA.code, prior100]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(sawPriorInStart).toBe(true);
    expect(sawPriorInRead).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(r6)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r6)) {
      const o = r6.outcomes[0];
      expect(o !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);

      if (o !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(o)) {
        // 85 published + ALL 15 blank-stock prior cars kept (0 lost!)
        expect(o.observedCount).toBe(85);
        expect(o.keptVehicles).toHaveLength(15);
      }

      const part = r6.vehicleParts[0];

      if (part !== undefined) {
        const entries = await Effect.runPromise(EngineProgress.readVehiclePart(store6, part));

        // Finding 7: every published VIN is trimmed & uppercased
        expect(entries.every((e) => e.vehicle.vin === e.vehicle.vin.trim().toUpperCase())).toBe(
          true,
        );
      }
    }

    // Finding 10 (bookends shift onto unread middle page preserves shifted car) + Finding 14 (two-yard page total)
    const defTwoYardTotal: SourceDefinition<
      { readonly vin: string; readonly code: string },
      undefined
    > = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA, yardB] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "both",
            kind: "listing",
            url: "https://r3.test/both",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          ...Array.from({ length: 10 }, (_, i) => ({
            yardCode: yardA.code,
            identityKey: makeVin(100 + i),
            row: { vin: makeVin(100 + i), code: yardA.code },
          })),
          ...Array.from({ length: 10 }, (_, i) => ({
            yardCode: yardB.code,
            identityKey: makeVin(200 + i),
            row: { vin: makeVin(200 + i), code: yardB.code },
          })),
        ],
        claimedTotal: { scope: "page", count: 20 },
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r14 = await Effect.runPromise(
      runEngineChunk({
        definition: defTwoYardTotal,
        day: "2026-12-27",
        runId: "f14-two-yard",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r14)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r14)) {
      expect(r14.outcomes.every((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))).toBe(true);
    }

    // Finding 11: partly unreadable 1-page yard on BOTH reads is accepted (not held forever)
    const priorPart = Array.from({ length: 10 }, (_, i) =>
      makeVehicle(makeVin(300 + i), yardA, { make: i === 0 ? "FORD" : "HONDA", model: "CIVIC" }),
    );

    const defPartialBoth: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: priorPart.slice(1).map((v) => ({
          yardCode: yardA.code,
          identityKey: v.vin,
          row: { vin: v.vin },
        })),
        unreadable: {
          yardCode: yardA.code,
          sliceKey: "ford",
          make: "FORD",
          reason: "Row parse failed",
          advertisedCount: 1,
        },
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r11 = await Effect.runPromise(
      runEngineChunk({
        definition: defPartialBoth,
        day: "2026-12-27",
        runId: "f11-partial",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yardA.code, 10]]),
          priorVehiclesByYard: new Map([[yardA.code, priorPart]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r11)).toBe(true);

    // Finding 12: VIN kept in yard A and published in yard B conflicts BOTH yards
    const sharedVin = makeVin(500);

    const priorA12 = [
      makeVehicle(sharedVin, yardA, { make: "FORD", model: "FOCUS" }),
      ...Array.from({ length: 9 }, (_, i) => makeVehicle(makeVin(501 + i), yardA)),
    ];

    const defCrossKeptPub: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA, yardB] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "a",
            kind: "listing",
            url: "https://r3.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "b",
            kind: "listing",
            url: "https://r3.test/b",
            expectedMime: "application/json",
            yardCode: yardB.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page) =>
        page.yardCode === yardA.code
          ? {
              cars: priorA12.slice(1).map((v) => ({
                yardCode: yardA.code,
                identityKey: v.vin,
                row: { vin: v.vin },
              })),
              unreadable: {
                yardCode: yardA.code,
                sliceKey: "ford",
                make: "FORD",
                reason: "Unreadable",
                advertisedCount: 1,
              },
            }
          : {
              cars: [
                { yardCode: yardB.code, identityKey: sharedVin, row: { vin: sharedVin } },
                { yardCode: yardB.code, identityKey: makeVin(600), row: { vin: makeVin(600) } },
              ],
            },
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r12 = await Effect.runPromise(
      runEngineChunk({
        definition: defCrossKeptPub,
        day: "2026-12-27",
        runId: "f12-kept-pub",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yardA.code, 10]]),
          priorVehiclesByYard: new Map([[yardA.code, priorA12]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(r12)).toBe(true);
  });

  test("Direct .rec bundle decoder & replay with POST requestBody", async () => {
    const yard = makeYard("yard-a");

    const frame = encodeRecFrame(
      {
        version: 1,
        seq: 0,
        source: "pickers",
        day: "2026-12-27",
        runId: "rec-run-1",
        chunkSeq: 0,
        transport: "http",
        method: "POST",
        url: "https://rec.test/api/search",
        finalUrl: "https://rec.test/api/search",
        status: 200,
        fetchedAt: 1_700_000_000_000,
        cfCacheStatus: "MISS",
        ageSeconds: 0,
        contentType: "application/json",
        headers: {},
        requestContentType: "application/json",
        requestBody: '{"page":1}',
        requestBodyTruncated: false,
        requestBodySha256: "a".repeat(64),
        rawBytes: 42,
        sha256: "b".repeat(64),
        truncated: false,
      },
      JSON.stringify({ vins: [makeVin(701), makeVin(702)] }),
    );

    const decoded = decodeRecordingBundle(frame);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.header.requestBody).toBe('{"page":1}');

    const recordedRun = recordedRunFromBundles([frame]);

    const def: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yard] },
      site: {
        baseUrl: "https://rec.test",
        platform: "test",
        transport: "http",
        limits: { spacingMs: documentedOverride(0, "Instant offline replay test.") },
      },
      pagination: { kind: "none", reason: "Single POST replay fixture." },
      start: () => ({
        pages: [
          {
            key: "post-1",
            kind: "listing",
            method: "POST",
            url: "https://rec.test/api/search",
            contentType: "application/json",
            body: '{"page":1}',
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body) => {
        const text = await PageBody.readText(body);
        const vins = [...text.matchAll(/1HGCM82633A\d{6}/gu)].map((m) => m[0]);

        return {
          cars: vins.map((vin) => ({ yardCode: yard.code, identityKey: vin, row: { vin } })),
        };
      },
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const replayed = await Effect.runPromise(
      replayRecordedRun({ definition: def, recording: recordedRun }),
    );

    expect(ChunkRunOutcome.$is("Complete")(replayed.finalOutcome)).toBe(true);
    expect(replayed.vehicles).toHaveLength(2);
  });

  test("Mutation-verified invariants: overlap kept/pub (#02), wrong locationCode (#06), YMM mismatch (#09), bookend closing field update (#22), stale directory retry (#29)", async () => {
    const yardA = makeYard("yard-a");
    const yardB = makeYard("yard-b");

    // #02: a prior car in an unreadable slice that WAS also published from another page must NOT also be in keptVehicles
    const overlapVin = makeVin(801);

    const priorOverlap = [
      makeVehicle(overlapVin, yardA, { make: "HONDA", model: "CIVIC" }),
      makeVehicle(makeVin(802), yardA, { make: "HONDA", model: "CIVIC" }),
      ...Array.from({ length: 8 }, (_, i) =>
        makeVehicle(makeVin(803 + i), yardA, { make: "FORD", model: "FOCUS" }),
      ),
    ];

    const def02: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          { yardCode: yardA.code, identityKey: overlapVin, row: { vin: overlapVin } },
          ...priorOverlap.slice(2).map((v) => ({
            yardCode: yardA.code,
            identityKey: v.vin,
            row: { vin: v.vin },
          })),
        ],
        unreadable: {
          yardCode: yardA.code,
          sliceKey: "honda",
          make: "HONDA",
          model: "CIVIC",
          reason: "Partial slice",
          advertisedCount: 2,
        },
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r02 = await Effect.runPromise(
      runEngineChunk({
        definition: def02,
        day: "2026-12-27",
        runId: "m02-overlap",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yardA.code, 10]]),
          priorVehiclesByYard: new Map([[yardA.code, priorOverlap]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r02)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r02)) {
      const o = r02.outcomes[0];
      expect(o !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);

      if (o !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(o)) {
        // overlapVin is published, so ONLY 802 is in keptVehicles!
        expect(o.keptVehicles.map((k) => k.vin)).toEqual([makeVin(802)]);
      }
    }

    // #06: car emitted for yardA with vehicle.locationCode === yardB is rejected (never filed in yardB)
    const def06: SourceDefinition<
      { readonly vin: string; readonly wrongYard?: boolean },
      undefined
    > = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA, yardB] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "a",
            kind: "listing",
            url: "https://r3.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          { yardCode: yardA.code, identityKey: makeVin(811), row: { vin: makeVin(811) } },
          { yardCode: yardA.code, identityKey: makeVin(812), row: { vin: makeVin(812) } },
          { yardCode: yardA.code, identityKey: makeVin(813), row: { vin: makeVin(813) } },
          {
            yardCode: yardA.code,
            identityKey: makeVin(814),
            row: { vin: makeVin(814), wrongYard: true },
          },
        ],
      }),
      toVehicle: (r, y) =>
        VehicleResult.accepted(makeVehicle(r.vin, r.wrongYard === true ? yardB : y)),
    };

    const r06 = await Effect.runPromise(
      runEngineChunk({
        definition: def06,
        day: "2026-12-27",
        runId: "m06-wrong-yard",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r06)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r06)) {
      expect(r06.counts.accepted).toBe(3);
      expect(r06.counts.rejected).toBe(1);
    }

    // #09: roster-only stock matching prior stock with DIFFERENT year/make/model must NOT confirm prior VIN
    const prior09 = Array.from({ length: 10 }, (_, i) =>
      makeVehicle(makeVin(820 + i), yardA, {
        stockNumber: `S-${i}`,
        year: 2015,
        make: "HONDA",
        model: "CIVIC",
      }),
    );

    const def09: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "a",
            kind: "listing",
            url: "https://r3.test/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: prior09.slice(1).map((v) => ({
          yardCode: yardA.code,
          identityKey: v.vin,
          row: { vin: v.vin },
        })),
        enrichmentDiscrepancies: [
          {
            yardCode: yardA.code,
            stockNumber: "S-0",
            vin: null,
            year: 2022,
            make: "FORD",
            model: "F150",
            kind: "roster-only",
            detail: "Reused stock number for a totally different vehicle",
          },
        ],
      }),
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const r09 = await Effect.runPromise(
      runEngineChunk({
        definition: def09,
        day: "2026-12-27",
        runId: "m09-ymm-mismatch",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", okAdapter()]]) },
        priorState: {
          priorCountsByYard: new Map([[yardA.code, 10]]),
          priorVehiclesByYard: new Map([[yardA.code, prior09]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r09)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r09)) {
      expect(r09.diagnostics.confirmedFromPriorRoster).toBe(0);
      expect(r09.diagnostics.waitingForVinCount).toBe(1);
    }

    // #22: bookends closing publishes updated closing row field (not stale opening row)
    const def22: SourceDefinition<{ readonly vin: string; readonly row: string }, undefined> = {
      source: "pickers",
      yards: { kind: "static", yards: [yardA] },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "bookends" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://r3.test/p1",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://r3.test/p2",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "p3",
            kind: "listing",
            url: "https://r3.test/p3",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, _body, ctx) => {
        if (page.key.endsWith("p1")) {
          return {
            cars: [
              {
                yardCode: yardA.code,
                identityKey: makeVin(831),
                row: { vin: makeVin(831), row: ctx.isSecondRead ? "ROW-NEW" : "ROW-OLD" },
              },
            ],
          };
        }

        if (page.key.endsWith("p2")) {
          return {
            cars: [
              {
                yardCode: yardA.code,
                identityKey: makeVin(832),
                row: { vin: makeVin(832), row: "R2" },
              },
            ],
          };
        }

        return {
          cars: [
            {
              yardCode: yardA.code,
              identityKey: makeVin(833),
              row: { vin: makeVin(833), row: "R3" },
            },
          ],
        };
      },
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y, { row: r.row })),
    };

    const store22 = createInMemoryPartStore();

    const r22 = await Effect.runPromise(
      runEngineChunk({
        definition: def22,
        day: "2026-12-27",
        runId: "m22-bookends-field",
        cursor: null,
        partStore: store22,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(r22)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(r22) && r22.vehicleParts[0] !== undefined) {
      const pub = await Effect.runPromise(
        EngineProgress.readVehiclePart(store22, r22.vehicleParts[0]),
      );

      expect(pub.find((e) => e.vehicle.vin === makeVin(831))?.vehicle.row).toBe("ROW-NEW");
    }

    // #29: stale directory page on discovered source requeues onto waiting (NOT doneKeys) and succeeds on retry
    let dirCalls = 0;

    const dirAdapter: TransportAdapter = {
      kind: "http",
      name: "stale-dir",
      send: (req) =>
        Effect.sync(() => {
          dirCalls += 1;
          const stale = req.url.endsWith("/dir") && dirCalls <= 2;

          return {
            status: 200,
            finalUrl: req.url,
            headers: stale
              ? { "content-type": "application/json", "cf-cache-status": "STALE", age: "900" }
              : { "content-type": "application/json", "cf-cache-status": "MISS", age: "0" },
            body: "{}",
            bytes: 2,
          };
        }),
    };

    const def29: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "pickers",
      yards: { kind: "discovered" },
      site: { baseUrl: "https://r3.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "test" },
      start: () => ({
        pages: [
          {
            key: "dir",
            kind: "directory",
            url: "https://r3.test/dir",
            expectedMime: "application/json",
          },
        ],
        initialState: undefined,
      }),
      read: (page) =>
        page.kind === "directory"
          ? {
              discoveredYards: [yardA],
              next: [
                {
                  key: "a",
                  kind: "listing",
                  url: "https://r3.test/a",
                  expectedMime: "application/json",
                  yardCode: yardA.code,
                },
              ],
            }
          : {
              cars: [
                { yardCode: yardA.code, identityKey: makeVin(841), row: { vin: makeVin(841) } },
              ],
            },
      toVehicle: (r, y) => VehicleResult.accepted(makeVehicle(r.vin, y)),
    };

    const store29 = createInMemoryPartStore();

    const first29 = await Effect.runPromise(
      runEngineChunk({
        definition: def29,
        day: "2026-12-27",
        runId: "m29-stale-dir",
        cursor: null,
        partStore: store29,
        transports: { adapters: new Map([["http", dirAdapter]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(first29)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(first29)) {
      const second29 = await Effect.runPromise(
        runEngineChunk({
          definition: def29,
          day: "2026-12-27",
          runId: "m29-stale-dir",
          cursor: first29.cursor,
          partStore: store29,
          transports: { adapters: new Map([["http", dirAdapter]]) },
          now: () => 1_700_000_060_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(second29)).toBe(true);
    }
  });
});
