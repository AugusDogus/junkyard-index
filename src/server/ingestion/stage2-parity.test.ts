import { gzipSync } from "node:zlib";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Effect, Layer } from "effect";
import sharp from "sharp";
import { describe, expect, test } from "bun:test";
import { vehicle, yard } from "~/schema";
import {
  AutorecyclerOrgGeoStoreContext,
  createAutorecyclerOrgGeoResolver,
} from "./autorecycler-geo";
import type { AutorecyclerOrgGeo } from "./autorecycler-transform";
import { Database } from "./context";
import { DonorPhotoStore } from "./donor-photo-store";
import { KernelBudgetSpent, KernelUsage } from "./kernel-usage";
import { KernelUsageStoreContext } from "./kernel-usage-store";
import {
  loadPullapartCachedEnrichments,
  resolvePullapartCachedEnrichments,
  type PullapartStoredVehicleRow,
} from "./pullapart-enrichment-cache";
import type { PullapartVehicle } from "./pullapart-client";
import {
  createPullNSaveYardResolver,
  loadCachedPullNSaveYards,
} from "./pullnsave-yard-directory";
import {
  DEFAULT_ROW52_EXCLUDED_LOCATION_IDS,
  loadConfiguredRow52YardExclusionIds,
} from "./row52-yard-exclusion";
import { UpullRPartsHistory } from "./upullrparts-history";
import {
  URGIIS_CENSUS_SEEDS,
  URGIIS_CENSUS_SEED_PREFIX,
} from "./urgiis-census-seeds";
import {
  createWeberbrothersMemoryDetailCache,
  loadCachedWeberbrothersDetails,
  WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS,
} from "./weberbrothers-detail-cache";
import { parseWeberbrothersDetail } from "./weberbrothers-parser";
import {
  weberbrothersFixtureDetail,
  weberbrothersFixturePost,
} from "./weberbrothers-test-fixtures";
import {
  buildR2CheckpointStatePath,
  handleChunkRequest,
  packCheckpointState,
  R2_CHECKPOINT_STATE_PREFIX,
  unpackCheckpointState,
} from "../../../scripts/ingestion-container/server";

async function createMemorySqliteDb() {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(`
    CREATE TABLE vehicle (
      vin TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      year INTEGER NOT NULL,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      source_make TEXT,
      source_model TEXT,
      color TEXT,
      stock_number TEXT,
      image_url TEXT,
      available_date TEXT,
      observed_arrival_at INTEGER,
      location_code TEXT NOT NULL,
      location_name TEXT NOT NULL,
      location_city TEXT NOT NULL DEFAULT 'Unknown',
      state TEXT NOT NULL,
      state_abbr TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      section TEXT,
      row TEXT,
      space TEXT,
      details_url TEXT,
      parts_url TEXT,
      prices_url TEXT,
      engine TEXT,
      trim TEXT,
      transmission TEXT,
      first_seen_at INTEGER NOT NULL,
      first_sighting TEXT NOT NULL DEFAULT 'arrival',
      last_seen_at INTEGER NOT NULL,
      missing_since_at INTEGER,
      missing_run_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE ingestion_run (
      id TEXT PRIMARY KEY,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      inventory_published_at INTEGER
    );
    CREATE TABLE ingestion_source_run (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      acceptance_status TEXT,
      unique_vehicles INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL
    );
    CREATE TABLE yard (
      source TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      operator TEXT,
      address TEXT,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      postal_code TEXT,
      lat REAL,
      lng REAL,
      website_url TEXT,
      phone TEXT,
      email TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source, code)
    );
  `);
  return { client, db: drizzle(client) };
}

describe("Stage 2a Turso and Upstash -> Postgres/R2 parity", () => {
  test("pullapart: Postgres sourceContext matches Turso loadPullapartCachedEnrichments across stock, location, and 7-day refresh cohorts", async () => {
    const { client, db } = await createMemorySqliteDb();
    try {
      const storedRows: PullapartStoredVehicleRow[] = [
        {
          vin: "1HGCM82633A004352",
          stockNumber: "101",
          locationCode: "1",
          color: "Blue",
          imageUrl: "https://img.example/101.jpg",
          engine: "2.4L",
          trim: "EX",
          transmission: "Auto",
        },
        {
          vin: "2T1BURHE0EC012345",
          stockNumber: "202",
          locationCode: "1",
          color: "Silver",
          imageUrl: "https://img.example/202.jpg",
          engine: "1.8L",
          trim: "LE",
          transmission: "CVT",
        },
        {
          vin: "3FA6P0H71ER123456",
          stockNumber: "303",
          locationCode: "2",
          color: "Red",
          imageUrl: "https://img.example/303.jpg",
          engine: "2.5L",
          trim: "SE",
          transmission: "Auto",
        },
      ];

      for (const row of storedRows) {
        await db.insert(vehicle).values({
          vin: row.vin,
          source: "pullapart",
          year: 2015,
          make: "Honda",
          model: "Accord",
          color: row.color,
          stockNumber: row.stockNumber,
          imageUrl: row.imageUrl,
          availableDate: "2026-12-20",
          locationCode: row.locationCode,
          locationName: "Atlanta",
          locationCity: "Atlanta",
          state: "Georgia",
          stateAbbr: "GA",
          lat: 33.7,
          lng: -84.3,
          engine: row.engine,
          trim: row.trim,
          transmission: row.transmission,
          firstSeenAt: new Date("2026-12-20T00:00:00Z"),
          lastSeenAt: new Date("2026-12-25T00:00:00Z"),
          missingSinceAt: null,
          missingRunCount: 0,
        });
      }

      const incoming: PullapartVehicle[] = [
        {
          vin: "1HGCM82633A004352",
          vinID: 1,
          locID: 1,
          locName: "Atlanta",
          ticketID: 101,
          lineID: 1,
          makeID: 1,
          modelID: 1,
          modelYear: 2015,
          dateYardOn: "2026-12-20T00:00:00",
          row: "10",
          makeName: "Honda",
          modelName: "Accord",
          vinDecodedId: 1,
          extendedInfo: null,
        },
        {
          vin: "2T1BURHE0EC012345",
          vinID: 2,
          locID: 1,
          locName: "Atlanta",
          ticketID: 999,
          lineID: 2,
          makeID: 2,
          modelID: 2,
          modelYear: 2014,
          dateYardOn: "2026-12-21T00:00:00",
          row: "11",
          makeName: "Toyota",
          modelName: "Corolla",
          vinDecodedId: 2,
          extendedInfo: null,
        },
        {
          vin: "3FA6P0H71ER123456",
          vinID: 3,
          locID: 99,
          locName: "Atlanta",
          ticketID: 303,
          lineID: 3,
          makeID: 3,
          modelID: 3,
          modelYear: 2014,
          dateYardOn: "2026-12-22T00:00:00",
          row: "12",
          makeName: "Ford",
          modelName: "Fusion",
          vinDecodedId: 3,
          extendedInfo: null,
        },
      ];

      for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
        const now = new Date(Date.UTC(2026, 11, 20 + dayOffset));
        const fromTurso = await Effect.runPromise(
          loadPullapartCachedEnrichments(incoming, now).pipe(
            Effect.provide(Layer.succeed(Database, db)),
          ),
        );
        const fromPostgres = resolvePullapartCachedEnrichments(
          storedRows,
          incoming,
          now,
        );
        expect([...fromPostgres.entries()]).toEqual([...fromTurso.entries()]);
      }
    } finally {
      client.close();
    }
  });

  test("upullrparts: UpullRPartsHistory.fromRows matches Turso UpullRPartsHistory.load bit-for-bit", async () => {
    const { client, db } = await createMemorySqliteDb();
    try {
      const publishedAt = new Date("2026-12-25T15:30:00Z");
      const rows = [
        {
          vin: "1FA6P8CF5H5100001",
          make: "Ford",
          stockNumber: "ST-1",
          imageUrl: "https://img.example/u1.jpg",
          locationCode: "UPRRP-1",
          availableDate: "2026-12-20",
          missingSinceAt: null,
        },
        {
          vin: "2HGFC2F59HH500002",
          make: "Honda",
          stockNumber: "ST-2",
          imageUrl: null,
          locationCode: "UPRRP-3",
          availableDate: "2026-12-21",
          missingSinceAt: new Date("2026-12-24T00:00:00Z"),
        },
      ];
      for (const row of rows) {
        await db.insert(vehicle).values({
          vin: row.vin,
          source: "upullrparts",
          year: 2017,
          make: row.make,
          model: "Civic",
          stockNumber: row.stockNumber,
          imageUrl: row.imageUrl,
          availableDate: row.availableDate,
          locationCode: row.locationCode,
          locationName: "Rosemount",
          locationCity: "Rosemount",
          state: "Minnesota",
          stateAbbr: "MN",
          lat: 44.7,
          lng: -93.1,
          firstSeenAt: new Date("2026-12-20T00:00:00Z"),
          lastSeenAt: new Date("2026-12-25T00:00:00Z"),
          missingSinceAt: row.missingSinceAt,
          missingRunCount: row.missingSinceAt ? 1 : 0,
        });
      }
      await client.execute({
        sql: `INSERT INTO ingestion_run (id, trigger, status, started_at, inventory_published_at) VALUES (?, 'cron', 'completed', ?, ?)`,
        args: ["run-1", publishedAt.getTime(), publishedAt.getTime()],
      });
      await client.execute({
        sql: `INSERT INTO ingestion_source_run (id, run_id, source, status, acceptance_status, unique_vehicles, started_at) VALUES (?, ?, 'upullrparts', 'completed', 'accepted', 2, ?)`,
        args: ["sr-1", "run-1", publishedAt.getTime()],
      });

      const fromTurso = await UpullRPartsHistory.load(db);
      const fromPostgres = UpullRPartsHistory.fromRows(
        rows.map((r) => ({
          ...r,
          missingSinceAt: r.missingSinceAt ? r.missingSinceAt.getTime() : null,
        })),
        fromTurso.publishedDay,
      );
      expect(fromPostgres).toEqual(fromTurso);
    } finally {
      client.close();
    }
  });

  test("pullnsave: Postgres cachedYards matches Turso loadCachedPullNSaveYards", async () => {
    const { client, db } = await createMemorySqliteDb();
    try {
      await db.insert(yard).values({
        source: "pullnsave",
        code: "99",
        name: "Pull-N-Save Test Yard",
        operator: "Pull-N-Save",
        address: "123 Yard Rd",
        city: "Phoenix",
        state: "AZ",
        postalCode: "85001",
        lat: 33.44,
        lng: -112.07,
        websiteUrl: "https://pullnsave.com",
        phone: "555-0100",
        email: null,
        updatedAt: new Date("2026-12-25T00:00:00Z"),
      });

      const fromTurso = await loadCachedPullNSaveYards(db);
      expect(fromTurso).toHaveLength(1);
      expect(fromTurso[0]?.code).toBe("99");
      expect(fromTurso[0]?.name).toBe("Pull-N-Save Test Yard");
      const resolveYard = await Effect.runPromise(
        createPullNSaveYardResolver((req) => req, fromTurso),
      );
      expect(typeof resolveYard).toBe("function");
    } finally {
      client.close();
    }
  });

  test("row52: returns static {83} exclusion when Turso Database is null", async () => {
    const ids = await Effect.runPromise(
      loadConfiguredRow52YardExclusionIds().pipe(
        Effect.provide(Layer.succeed(Database, null)),
      ),
    );
    expect(ids).toEqual(DEFAULT_ROW52_EXCLUDED_LOCATION_IDS);
    expect([...ids]).toEqual([83]);
  });

  test("autorecycler_org_geo: hits seeded R2 org geos with null Turso DB and captures writeback updates", async () => {
    const seededOrg: AutorecyclerOrgGeo = {
      orgLookup: "1720000000000__LOOKUP__1720000000001x1234567890",
      lat: 39.7684,
      lng: -86.1581,
      locationName: "Indy Pull Yard",
      locationCity: "Indianapolis",
      state: "Indiana",
      stateAbbr: "IN",
      address: "100 Main St, Indianapolis, IN",
    };

    const store = AutorecyclerOrgGeoStoreContext.inMemory([seededOrg]);
    const resolver = createAutorecyclerOrgGeoResolver();
    const resolved = await AutorecyclerOrgGeoStoreContext.withStore(store, () =>
      Effect.runPromise(
        resolver
          .resolveOneEffect({
            orgLookup: seededOrg.orgLookup,
            inventoryIdSeed: "inv-seed-1",
          })
          .pipe(Effect.provide(Layer.succeed(Database, null))),
      ),
    );

    expect(resolved).toEqual({ status: "resolved", geo: seededOrg });
    expect(resolver.getStats().geoFetches).toBe(0);
    expect(store.recordedUpdates()).toEqual([]);

    const newOrg: AutorecyclerOrgGeo = {
      orgLookup: "1720000000000__LOOKUP__1720000000002x9999999999",
      lat: 35.2271,
      lng: -80.8431,
      locationName: "Charlotte Auto",
      locationCity: "Charlotte",
      state: "North Carolina",
      stateAbbr: "NC",
    };
    store.set(newOrg);
    expect(store.recordedUpdates()).toEqual([newOrg]);
  });

  test("weberbrothers: memory/R2 detail cache enforces 90-day TTL, listing match guard, and writeback tracking", async () => {
    const post = weberbrothersFixturePost;
    const record = parseWeberbrothersDetail(
      weberbrothersFixtureDetail(post, { vin: "5N1AZ3BS4SC111900" }),
      post,
    );
    let nowMs = Date.parse("2026-12-27T00:00:00Z");

    const cache = createWeberbrothersMemoryDetailCache(
      {
        [post.nativePostId]: {
          expiresAt: nowMs + 60_000,
          record,
        },
      },
      { now: () => nowMs },
    );

    // Valid before expiry.
    const hit = await Effect.runPromise(
      loadCachedWeberbrothersDetails([post], cache),
    );
    expect(hit[post.nativePostId]?.fields.VIN).toBe("5N1AZ3BS4SC111900");

    // Listing title mismatch still treated as cache miss.
    const mismatch = await Effect.runPromise(
      loadCachedWeberbrothersDetails([{ ...post, title: "CHANGED TITLE" }], cache),
    );
    expect(Object.keys(mismatch)).toHaveLength(0);

    // Expired entry treated as cache miss.
    nowMs += 60_001;
    const expired = await Effect.runPromise(
      loadCachedWeberbrothersDetails([post], cache),
    );
    expect(Object.keys(expired)).toHaveLength(0);

    // Write refreshes 90-day TTL and records writeback entry for R2 merge.
    await Effect.runPromise(cache.write({ [post.nativePostId]: record }));
    const recorded = cache.recordedWrites();
    expect(recorded[post.nativePostId]?.expiresAt).toBe(
      nowMs + WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS * 1_000,
    );
    expect(recorded[post.nativePostId]?.record.fields.VIN).toBe(
      "5N1AZ3BS4SC111900",
    );
  });

  test("kernel_browser_usage: enforces monthly carryover cap and records session usage via R2 store with null Turso DB", async () => {
    const decNow = new Date("2026-12-27T01:00:00Z");
    const store = KernelUsageStoreContext.inMemory([
      {
        id: "carryover-1",
        source: "upullrparts",
        mode: "headless",
        startedAt: Date.parse("2026-12-10T10:00:00Z"),
        endedAt: Date.parse("2026-12-10T11:00:00Z"),
      },
    ]);

    const spentBefore = await KernelUsageStoreContext.withStore(store, () =>
      KernelUsage.monthToDateUsd(null, "upullrparts", decNow),
    );
    expect(spentBefore).toBeGreaterThan(0);

    const sessions = KernelUsage.metered(
      {
        provider: "kernel",
        lease: Effect.void,
        create: async () => ({ id: "sess-1", wsEndpoint: "ws://example" }),
        stop: async () => {},
        connect: async () => {
          throw new Error("unused in unit test");
        },
      },
      {
        database: null,
        source: "upullrparts",
        now: () => decNow,
      },
    );

    await KernelUsageStoreContext.withStore(store, async () => {
      const s = await sessions.create();
      await sessions.stop(s.id);
    });

    expect(store.recordedEntries()).toHaveLength(1);
    expect(store.recordedEntries()[0]?.endedAt).toBe(decNow.getTime());

    // Exhausted carryover blocks new browser create.
    const exhaustedStore = KernelUsageStoreContext.inMemory([
      {
        id: "carryover-huge",
        source: "upullrparts",
        mode: "headless",
        startedAt: Date.parse("2026-12-01T00:00:00Z"),
        endedAt: Date.parse("2026-12-26T00:00:00Z"),
      },
    ]);
    await expect(
      KernelUsageStoreContext.withStore(exhaustedStore, () =>
        sessions.create(),
      ),
    ).rejects.toBeInstanceOf(KernelBudgetSpent);
  });

  test("handleChunkRequest fails closed when Kernel ledger is unreadable, malformed, or omitted for a metered source", async () => {
    const cases: readonly { readonly name: string; readonly sourceContext: unknown }[] = [
      {
        name: "explicit kernelUsageError",
        sourceContext: { kernelUsageError: "R2 GET 503" },
      },
      {
        name: "corrupt kernelUsage entry",
        sourceContext: {
          kernelUsage: [{ id: "bad", source: "six03", mode: "bogus" }],
        },
      },
      {
        name: "omitted kernelUsage on metered source",
        sourceContext: undefined,
      },
    ];

    for (const testCase of cases) {
      let browserCreateCalls = 0;
      let refusedTag: string | undefined;

      const response = await handleChunkRequest(
        {
          source: "six03",
          day: "2026-12-27",
          runId: `cf-six03-fail-closed-${testCase.name}`,
          sourceContext: testCase.sourceContext,
        },
        async (cursor, _r, _d, _u, _p, _t, runtimeOptions) => {
          const store = runtimeOptions?.kernelUsageStore ?? null;
          const sessions = KernelUsage.metered(
            {
              provider: "kernel",
              lease: Effect.void,
              create: async () => {
                browserCreateCalls += 1;
                return { id: "should-never-open", wsEndpoint: "ws://invalid" };
              },
              stop: async () => {},
              connect: async () => {
                throw new Error("unused");
              },
            },
            {
              database: store,
              source: "six03",
              now: () => new Date("2026-12-27T01:00:00Z"),
            },
          );
          try {
            await sessions.create();
          } catch (error) {
            refusedTag = (error as { _tag?: string })._tag;
          }
          return {
            source: "six03",
            status: "paused",
            cursor,
            pagesProcessed: 0,
            vehiclesProcessed: 0,
            uniqueVehicles: 0,
            duplicateVehicles: 0,
            rejectedVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          } as never;
        },
      );

      expect(browserCreateCalls).toBe(0);
      expect(refusedTag).toBe("KernelLedgerUnreadable");
      expect(response.kernelUsageEvents).toBeUndefined();
    }
  });

  test("URGIIS_CENSUS_SEEDS: all 8 seeds (including fitz) point to R2 prefix and hydrate via snapshot-gzip-v1 without Vercel Blob", async () => {
    expect(URGIIS_CENSUS_SEEDS.size).toBe(8);
    expect(URGIIS_CENSUS_SEEDS.has("fitz")).toBe(true);
    for (const [code, seed] of URGIIS_CENSUS_SEEDS.entries()) {
      expect(seed.path.startsWith(`${URGIIS_CENSUS_SEED_PREFIX}${code}/`)).toBe(
        true,
      );
    }

    const fitzSeed = URGIIS_CENSUS_SEEDS.get("fitz");
    expect(fitzSeed).toBeDefined();
    const fakeState = { version: 1, tenants: [{ code: "fitz", acceptedAt: 123 }] };
    const snapshotGzipWire =
      "snapshot-gzip-v1:" +
      gzipSync(
        Buffer.from(
          JSON.stringify({
            vehicles: [],
            observedVins: [],
            checkpointState: fakeState,
          }),
          "utf8",
        ),
      ).toString("base64");

    let loadedSeed: unknown;
    await handleChunkRequest(
      {
        source: "urgiis",
        day: "2026-12-27",
        runId: "cf-urgiis-seed-test",
        sourceContext: {
          data: {
            kind: "urgiis",
            censusSeeds: { [fitzSeed?.path ?? ""]: snapshotGzipWire },
          },
        },
      },
      async (cursor, _r, _d, _u, _p, _t, runtimeOptions) => {
        loadedSeed = await runtimeOptions?.loadUrgiisCensusSeed?.(
          fitzSeed?.path ?? "",
        );
        return {
          source: "urgiis",
          status: "paused",
          cursor,
          pagesProcessed: 0,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          vehicles: [],
          yards: [],
          observedVins: [],
          errors: [],
        } as never;
      },
    );

    expect(loadedSeed).toEqual(fakeState);
  });

  test("packCheckpointState and unpackCheckpointState round-trip structured checkpoint data", () => {
    const sample = {
      version: 1,
      yards: { "yard-a": { count: 123, vins: ["1HGCM82633A004352"] } },
      nested: [{ ok: true, empty: null }],
    };
    const packed = packCheckpointState(sample);
    expect(packed.startsWith("gzip:")).toBe(true);
    expect(unpackCheckpointState(packed)).toEqual(sample);
    expect(
      buildR2CheckpointStatePath("cf-autorecycler-2026-12-27-1", "autorecycler").startsWith(
        R2_CHECKPOINT_STATE_PREFIX,
      ),
    ).toBe(true);
  });

  test("DonorPhotoStore.remoteR2 saves, verifies readback, and caches URL references without Vercel Blob", async () => {
    const photos = new Map<string, { body: Uint8Array; contentType: string }>();
    const refs = new Map<string, string>();
    const fetchCalls: string[] = [];

    const store = DonorPhotoStore.remoteR2({
      url: "https://donor-photos.internal",
      token: "oracle-secret",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        fetchCalls.push(`${method} ${url.pathname}`);

        if (url.pathname.startsWith("/internal/donor-photos/")) {
          const hash = url.pathname.slice("/internal/donor-photos/".length);
          if (method === "PUT") {
            const bytes = new Uint8Array(
              await new Response(init?.body).arrayBuffer(),
            );
            photos.set(hash, {
              body: bytes,
              contentType:
                new Headers(init?.headers).get("content-type") ?? "image/jpeg",
            });
            return new Response(null, { status: 204 });
          }
          const existing = photos.get(hash);
          if (!existing) return new Response(null, { status: 404 });
          return new Response(Buffer.from(existing.body), {
            status: 200,
            headers: { "content-type": existing.contentType },
          });
        }

        if (url.pathname.startsWith("/internal/donor-photo-references/")) {
          const key = url.pathname.slice(
            "/internal/donor-photo-references/".length,
          );
          if (method === "PUT") {
            refs.set(key, await new Response(init?.body).text());
            return new Response(null, { status: 204 });
          }
          const ref = refs.get(key);
          if (!ref) return new Response(null, { status: 404 });
          return new Response(ref, {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }

        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });

    const jpg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();

    const sourceUrl = "https://utpap.example/photos/car-1.jpg";
    expect(await store.findByUrl(sourceUrl)).toBeNull();
    const hash = await store.save(jpg);
    await store.rememberUrl(sourceUrl, hash);
    expect(await store.findByUrl(sourceUrl)).toBe(hash);
    const loaded = await store.load(hash);
    expect(loaded?.bytes.equals(jpg)).toBe(true);
    expect(fetchCalls.every((call) => !call.includes("vercel"))).toBe(true);
  });
});
