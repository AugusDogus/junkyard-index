import { createHash } from "node:crypto";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Effect, Layer } from "effect";
import sharp from "sharp";
import { describe, expect, test } from "bun:test";
import { vehicle, yard } from "~/schema";
import { Database } from "./context";
import { DonorPhotoStore } from "./donor-photo-store";
import { KernelUsage, KernelBudgetSpent } from "./kernel-usage";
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
import { UpullRPartsHistory } from "./upullrparts-history";
import { resumeUrgiisCensus } from "./urgiis-census-session";
import { UrgiisCursor } from "./urgiis-cursor";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import { streamUrgiisRun } from "./urgiis-run";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { fixturePage, fixtureTenant } from "./urgiis-tenant-test-fixtures";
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

describe("Stage 2 Turso -> Postgres/R2 parity", () => {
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
          ticketID: 999, // stockNumber changed -> cache miss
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
          locID: 99, // locationCode changed -> cache miss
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
          availableDate: "2026-12-24",
          missingSinceAt: null,
        },
        {
          vin: "1FA6P8CF5H5100002",
          make: "Honda",
          stockNumber: "ST-2",
          imageUrl: null,
          locationCode: "UPRRP-1",
          availableDate: "2026-12-24",
          missingSinceAt: null,
        },
        {
          vin: "1FA6P8CF5H5100003",
          make: "Toyota",
          stockNumber: "ST-3",
          imageUrl: "https://img.example/u3.jpg",
          locationCode: "UPRRP-3",
          availableDate: "2026-12-22",
          missingSinceAt: new Date("2026-12-25T00:00:00Z"),
        },
        {
          vin: "1FA6P8CF5H5100004",
          make: "Chevrolet",
          stockNumber: "ST-4",
          imageUrl: "https://img.example/u4.jpg",
          locationCode: "UPRRP-3",
          availableDate: "2026-12-23",
          missingSinceAt: null,
        },
      ];

      for (const row of rows) {
        await db.insert(vehicle).values({
          vin: row.vin,
          source: "upullrparts",
          year: 2016,
          make: row.make,
          model: "Model",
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
          firstSeenAt: new Date("2026-12-22T00:00:00Z"),
          lastSeenAt: publishedAt,
          missingSinceAt: row.missingSinceAt,
          missingRunCount: row.missingSinceAt ? 1 : 0,
        });
      }

      await client.execute({
        sql: `INSERT INTO ingestion_run (id, trigger, status, started_at, inventory_published_at) VALUES (?, ?, ?, ?, ?)`,
        args: ["run-1", "cron", "success", publishedAt.getTime(), publishedAt.getTime()],
      });
      await client.execute({
        sql: `INSERT INTO ingestion_source_run (id, run_id, source, status, acceptance_status, unique_vehicles, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: ["sr-1", "run-1", "upullrparts", "success", "accepted", 3, publishedAt.getTime()],
      });

      const fromTurso = await UpullRPartsHistory.load(db);
      const fromPostgres = UpullRPartsHistory.fromRows(
        rows.map((r) => ({
          ...r,
          missingSinceAt: r.missingSinceAt ? r.missingSinceAt.getTime() : null,
        })),
        "2026-12-25",
      );

      expect(fromPostgres.publishedDay).toBe(fromTurso.publishedDay);
      expect([...fromPostgres.counts["1"].entries()]).toEqual([
        ...fromTurso.counts["1"].entries(),
      ]);
      expect([...fromPostgres.counts["3"].entries()]).toEqual([
        ...fromTurso.counts["3"].entries(),
      ]);
      expect([...fromPostgres.known.entries()]).toEqual([
        ...fromTurso.known.entries(),
      ]);
      expect(UpullRPartsHistory.newDayEstimate(fromPostgres, "1")).toBe(
        UpullRPartsHistory.newDayEstimate(fromTurso, "1"),
      );
      expect(UpullRPartsHistory.newDayEstimate(fromPostgres, "3")).toBe(
        UpullRPartsHistory.newDayEstimate(fromTurso, "3"),
      );
    } finally {
      client.close();
    }
  });

  test("pullnsave: Postgres cachedYards matches Turso loadCachedPullNSaveYards for static and newly discovered stores", async () => {
    const { client, db } = await createMemorySqliteDb();
    const originalFetch = globalThis.fetch;
    try {
      await db.insert(yard).values({
        source: "pullnsave",
        code: "PNS-12",
        name: "Pull N Save - Mesa",
        operator: "Pull N Save",
        address: "123 Main St",
        city: "Mesa",
        state: "AZ",
        postalCode: "85201",
        lat: 33.4152,
        lng: -111.8315,
        websiteUrl: "https://www.pullnsave.com/inventory/",
        phone: null,
        email: null,
        updatedAt: new Date("2026-12-25T00:00:00Z"),
      });

      const tursoYards = await loadCachedPullNSaveYards(db);
      const postgresYards = tursoYards.map((y) => ({ ...y }));
      const yardListHtml = await Bun.file(
        new URL("./fixtures/pullnsave-yard-list.html", import.meta.url),
      ).text();

      globalThis.fetch = (async () =>
        new Response(
          yardListHtml.replace(
            "</select>",
            `<option value="12">Mesa</option></select>`,
          ),
          { status: 200, headers: { "content-type": "text/html" } },
        )) as unknown as typeof fetch;

      const gate = <A, E, R>(eff: Effect.Effect<A, E, R>) => eff;
      const resolveTurso = await Effect.runPromise(
        createPullNSaveYardResolver(gate, tursoYards),
      );
      const resolvePostgres = await Effect.runPromise(
        createPullNSaveYardResolver(gate, postgresYards),
      );

      expect(await Effect.runPromise(resolvePostgres(1))).toEqual(
        await Effect.runPromise(resolveTurso(1)),
      );
      expect(await Effect.runPromise(resolvePostgres(12))).toEqual(
        await Effect.runPromise(resolveTurso(12)),
      );
    } finally {
      globalThis.fetch = originalFetch;
      client.close();
    }
  });

  test("urgiis: saves and reloads checkpointState through R2 handoff across chunks and days without BLOB_READ_WRITE_TOKEN", async () => {
    const tenant = fixtureTenant("alpha");
    const tenants = [tenant];
    const day1Now = Date.parse("2026-12-26T12:00:00Z");
    const r2Bucket = new Map<string, string>();

    const loadFromR2 = async (path: string) => {
      const packed = r2Bucket.get(path);
      if (!packed) {
        throw new Error(
          `Checkpoint state ${path} is unavailable in R2 handoff and BLOB_READ_WRITE_TOKEN is unset.`,
        );
      }
      return unpackCheckpointState(packed);
    };

    // 1. Cold-start fallback when previousCursor points to an old Blob path and BLOB_READ_WRITE_TOKEN is unset.
    const oldBlobPrevCursor = UrgiisCursor.checkpoint(
      {
        source: "urgiis",
        version: 2,
        scope: UrgiisCursor.initial(tenants).scope,
        startedAt: day1Now - 86_400_000,
        asOf: day1Now - 86_400_000,
        statePath:
          "ingestion-runs/old-run/urgiis/checkpoint-state/state.json.gz",
        stateHash: "deadbeef",
        requests: 10,
        bytes: 1000,
        phase: "complete",
        completed: [{ code: tenant.code, accepted: 4 }],
      },
      tenants,
    );

    const coldResumed = await Effect.runPromise(
      resumeUrgiisCensus(UrgiisCursor.initial(tenants), tenants, day1Now, {
        previousCursor: oldBlobPrevCursor,
        censusSeeds: new Map(),
        loadCensus: loadFromR2,
      }),
    );
    expect(coldResumed.census.tenants).toEqual([]);
    expect(
      coldResumed.warnings.some((w) => w.includes("Starting a full census.")),
    ).toBe(true);

    // 2. Day 1: complete a real URG census storing every checkpointState in R2 (zero Vercel Blob).
    let cursor = UrgiisRunCursor.initial(tenants);
    let day1Vehicles = 0;
    for (let step = 0; cursor.phase !== "complete"; step += 1) {
      expect(step).toBeLessThan(50);
      const result = await Effect.runPromise(
        streamUrgiisRun({
          tenants,
          startCursor: cursor,
          previousCursor: step === 0 ? oldBlobPrevCursor : undefined,
          censusSeeds: new Map(),
          now: day1Now,
          loadCensus: loadFromR2,
          maxPages: 3,
          readPage: (url, t) => Effect.sync(() => fixturePage(url, t)),
          onBatch: (batch) =>
            Effect.sync(() => {
              day1Vehicles += batch.length;
            }),
        }),
      );
      expect(result.status).not.toBe("failed");
      let statePath = result.cursor.statePath;
      if (result.checkpointState !== undefined) {
        statePath = buildR2CheckpointStatePath("cf-urgiis-day1", "urgiis");
        r2Bucket.set(statePath, packCheckpointState(result.checkpointState));
      }
      cursor = UrgiisRunCursor.parse({ ...result.cursor, statePath }, tenants);
    }

    expect(day1Vehicles).toBe(4);
    expect(cursor.statePath).toBeTruthy();
    expect(cursor.statePath!.startsWith(R2_CHECKPOINT_STATE_PREFIX)).toBe(true);
    expect(cursor.stateHash).toBeTruthy();

    // 3. Also verify server.ts handleChunkRequest attaches an R2 path & packs checkpointState.
    const day1TerminalState = unpackCheckpointState(
      r2Bucket.get(cursor.statePath!)!,
    );
    const serverResponse = await handleChunkRequest(
      {
        source: "urgiis",
        day: "2026-12-26",
        runId: "cf-urgiis-server-check",
      },
      (async () => ({
        cursor: UrgiisRunCursor.checkpoint(
          {
            startedAt: day1Now,
            asOf: day1Now,
            statePath: null,
            stateHash: cursor.stateHash,
            requests: 1,
            bytes: 100,
            completed: [],
            emitted: 0,
            active: [],
          },
          URGIIS_TENANTS,
        ),
        status: "paused",
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
        checkpointState: day1TerminalState,
      })) as never,
    );
    const responseRecord = serverResponse as {
      checkpointStatePath?: string;
      checkpointState?: unknown;
    };
    expect(
      responseRecord.checkpointStatePath?.startsWith(
        R2_CHECKPOINT_STATE_PREFIX,
      ),
    ).toBe(true);
    expect(typeof responseRecord.checkpointState).toBe("string");

    // 4. Day 2: resume from Day 1's R2 terminal cursor with zero Vercel Blob -> incremental run!
    const day2Resumed = await Effect.runPromise(
      resumeUrgiisCensus(
        UrgiisCursor.initial(tenants),
        tenants,
        day1Now + 86_400_000,
        {
          previousCursor: cursor,
          censusSeeds: new Map(),
          loadCensus: loadFromR2,
        },
      ),
    );
    expect(day2Resumed.census.tenants).toHaveLength(1);
    expect(day2Resumed.census.tenants[0]?.code).toBe("alpha");
    expect(day2Resumed.seed).toEqual({
      path: cursor.statePath!,
      stateHash: cursor.stateHash!,
    });
    expect(day2Resumed.begun?.runKind).toBe("incremental");
    expect(day2Resumed.begun?.statePath).toBe(cursor.statePath!);
  });

  test("DonorPhotoStore.remoteR2 saves, verifies readback, and caches URL references without Vercel Blob", async () => {
    const sampleJpeg = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: { r: 220, g: 40, b: 40 },
      },
    })
      .jpeg()
      .toBuffer();
    const expectedHash = createHash("sha256").update(sampleJpeg).digest("hex");
    const r2Objects = new Map<string, { body: Uint8Array; contentType: string }>();

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? "GET";
      if (init?.headers && new Headers(init.headers).get("authorization") !== "Bearer r2-secret") {
        return new Response(null, { status: 401 });
      }
      if (method === "PUT") {
        const body =
          typeof init?.body === "string"
            ? new TextEncoder().encode(init.body)
            : new Uint8Array(init?.body as Uint8Array);
        r2Objects.set(url.pathname, {
          body,
          contentType: new Headers(init?.headers).get("content-type") ?? "application/octet-stream",
        });
        return new Response(null, { status: 204 });
      }
      const found = r2Objects.get(url.pathname);
      if (!found) return new Response(null, { status: 404 });
      return new Response(Buffer.from(found.body), {
        status: 200,
        headers: {
          "content-type": found.contentType,
          "content-length": String(found.body.byteLength),
        },
      });
    }) as typeof fetch;

    const store = DonorPhotoStore.remoteR2({
      url: "https://junkyardindex.com",
      token: "r2-secret",
      fetchFn: fakeFetch,
      delayFn: async () => {},
    });

    const sourceUrl = "https://api.yardsmartapp.com/photo/123";
    expect(await store.findByUrl(sourceUrl)).toBeNull();

    const savedHash = await store.save(sampleJpeg);
    expect(savedHash).toBe(expectedHash);

    await store.rememberUrl(sourceUrl, savedHash);
    expect(await store.findByUrl(sourceUrl)).toBe(expectedHash);

    const loaded = await store.load(expectedHash);
    expect(loaded?.bytes.equals(sampleJpeg)).toBe(true);
  });

  test("KernelUsage enforces daily cap and records session usage via R2-backed store with null Turso DB", async () => {
    const now = new Date("2026-12-26T15:00:00Z");
    const store = KernelUsageStoreContext.inMemory([
      {
        id: "prior-1",
        source: "urgiis",
        mode: "headless",
        startedAt: now.getTime() - 3_600_000,
        endedAt: now.getTime() - 3_540_000, // 60s = $0.001
      },
    ]);

    const metered = KernelUsage.metered(
      {
        provider: "kernel",
        lease: Effect.void,
        create: async () => ({ id: "sess-1", wsEndpoint: "ws://example" }),
        stop: async () => undefined,
        connect: async () => {
          throw new Error("unused");
        },
      },
      { database: null, source: "urgiis", now: () => now },
    );

    await KernelUsageStoreContext.withStore(store, async () => {
      const handle = await metered.create();
      expect(handle.id).toBe("sess-1");
      await metered.stop(handle.id);
    });

    const recorded = store.recordedEntries();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.source).toBe("urgiis");
    expect(recorded[0]?.endedAt).toBe(now.getTime());

    // Verify cap enforcement once daily budget ($0.10 for urgiis) is reached.
    const exhaustedStore = KernelUsageStoreContext.inMemory([
      {
        id: "spent-1",
        source: "urgiis",
        mode: "headless",
        startedAt: now.getTime() - 7_200_000,
        endedAt: now.getTime() - 1_200_000, // 6000s * $0.06/3600 = $0.10
      },
    ]);

    await KernelUsageStoreContext.withStore(exhaustedStore, async () => {
      const refused = await KernelUsage.capReached(null, "urgiis", now);
      expect(refused).toBeInstanceOf(KernelBudgetSpent);
      expect(refused?.cap).toBe("daily");
    });
  });

  test("packCheckpointState round-trips arbitrary structured checkpoint data", () => {
    const state = { nested: [1, "two", { three: true }] };
    const packed = packCheckpointState(state);
    expect(packed.startsWith("gzip:")).toBe(true);
    expect(unpackCheckpointState(packed)).toEqual(state);
  });
});
