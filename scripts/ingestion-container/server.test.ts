import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";
import { BEAVERS_TRANSIENT_COOLDOWN } from "../../src/server/ingestion/beavers-client";
import { CALTON_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/calton-client";
import { CENTRAL_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/central-client";
import { JIMSIMPORT_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/jimsimport-client";
import { SCOTTS_MID_CRAWL_403_COOLDOWN } from "../../src/server/ingestion/scotts-client";
import {
  getDurableSourceDefinition,
  parseDurableSourceCursor,
} from "../../src/server/ingestion/durable-source";
import {
  PickersCoverageCursor,
} from "../../src/server/ingestion/pickers-coverage-cursor";
import {
  PICKERS_MAX_CURSOR_BYTES,
  PickersCursor,
  pickersPayload,
  pickersReceipt,
  pickersScopeHash,
  type PickersState,
} from "../../src/server/ingestion/pickers-cursor";
import { pickersHash, type PickersNativeRow } from "../../src/server/ingestion/pickers-parser";
import { IngestionSnapshotStore } from "../../src/server/ingestion/ingestion-snapshot-store";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "../../src/server/ingestion/provider-chunk-clock";
import { WEBERBROTHERS_TRANSIENT_COOLDOWN } from "../../src/server/ingestion/weberbrothers-client";
import { ProviderFailure } from "../../src/server/ingestion/provider-failure";
import { ShopifyYardProviderError } from "../../src/server/ingestion/shopify-yard-client";
import { URGIIS_MAX_CURSOR_BYTES } from "../../src/server/ingestion/urgiis-cursor";
import {
  createIdleShutdownTracker,
  createIngestionContainerHandler,
  DEFAULT_IDLE_SHUTDOWN_MS,
  extractChunkYardIssues,
  handleChunkRequest,
  packCheckpointState,
  packCursor,
  parseIdleShutdownMs,
  unpackCursor,
} from "./server";

test("health endpoint advertises all 106 production ingestion sources", async () => {
  const handler = createIngestionContainerHandler({ secret: "test-secret" });
  const res = await handler(new Request("http://container/health"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ready: true, sources: 106 });
  expect(INGESTION_SOURCES.length).toBe(106);
});

test("a listed VIN keeps its place in the response when its chunk reports no yard", async () => {
  const chunkWith = async (yards: { code: string }[]) => {
    const handler = createIngestionContainerHandler({
      secret: "test-secret",
      fetcher: (async (cursor: Record<string, unknown>) => ({
        cursor,
        status: "paused",
        pagesProcessed: 1,
        vehiclesProcessed: 1,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 1,
        errors: [],
        vehicles: [],
        yards,
        observedVins: ["1HGCM82633A004352"],
      })) as never,
    });
    const res = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "tritown",
          day: "2026-12-11",
          runId: "r1",
        }),
      }),
    );
    return ((await res.json()) as { observedVins: unknown }).observedVins;
  };

  expect(await chunkWith([])).toEqual([
    { vin: "1HGCM82633A004352", locationCode: "*" },
  ]);
  expect(await chunkWith([{ code: "TT-1" }])).toEqual([
    { vin: "1HGCM82633A004352", locationCode: "TT-1" },
  ]);
});

test("chunk endpoint enforces bearer auth and dispatches cleanly with terminal verification", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>) => ({
      cursor: { ...cursor, done: true },
      status: "complete",
      pagesProcessed: 1,
      vehiclesProcessed: 2,
      uniqueVehicles: 2,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const unauth = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      body: JSON.stringify({ source: "aero", day: "2026-12-11", runId: "r1" }),
    }),
  );
  expect(unauth.status).toBe(401);

  const ok = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ source: "row52", day: "2026-12-11", runId: "r1" }),
    }),
  );
  expect(ok.status).toBe(200);
  const body = (await ok.json()) as {
    source: string;
    status: string;
    terminal: boolean;
  };
  expect(body.source).toBe("row52");
  expect(body.status).toBe("complete");
  expect(body.terminal).toBe(true);
});

test("a chunk's reply carries what each yard's reads took", async () => {
  const read = {
    host: "yard.test",
    opened: true,
    opens: 1,
    pages: 3,
    seconds: 14,
    usd: 0.002,
  };
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>, ...rest: unknown[]) => {
      const options = rest.at(-1) as {
        kernelUsageStore: { recordYardRead: (value: typeof read) => void };
      };
      options.kernelUsageStore.recordYardRead(read);
      return {
        cursor: { ...cursor, done: true },
        status: "complete",
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });
  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ source: "row52", day: "2026-12-31", runId: "r1" }),
    }),
  );
  expect(await response.json()).toMatchObject({ yardReads: [read] });
});

test("a failed U Pull R Parts chunk's HTTP 500 carries the Kernel browsers it opened", async () => {
  const fail = async (source: string, opensBrowser: boolean) => {
    const handler = createIngestionContainerHandler({
      secret: "test-secret",
      fetcher: async (...args) => {
        const store = args[6]?.kernelUsageStore;
        if (opensBrowser) {
          await store?.recordStart({
            id: "browser-1",
            source,
            mode: "headful",
            startedAt: 1_000,
          });
          await store?.recordEnd("browser-1", 91_000);
        }
        throw new Error("getVehicles failed");
      },
    });
    const response = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify({
          source,
          day: "2027-01-01",
          runId: "r1",
          sourceContext: { kernelUsage: [] },
        }),
      }),
    );
    expect(response.status).toBe(500);
    return response.json();
  };

  expect(await fail("upullrparts", true)).toEqual({
    error: "getVehicles failed",
    kernelUsageEvents: [
      {
        id: "browser-1",
        source: "upullrparts",
        mode: "headful",
        startedAt: 1_000,
        endedAt: 91_000,
      },
    ],
  });
  // Opening none is reported too, so the Worker bills nothing for the chunk.
  expect(await fail("upullrparts", false)).toEqual({
    error: "getVehicles failed",
    kernelUsageEvents: [],
  });
  expect(await fail("row52", false)).toEqual({ error: "getVehicles failed" });
});

test("releasing the browser needs the secret, and reports when none is held", async () => {
  const handler = createIngestionContainerHandler({ secret: "test-secret" });
  const release = (headers: Record<string, string>) =>
    handler(
      new Request("http://container/browsers/release", {
        method: "POST",
        headers,
        body: "{}",
      }),
    );
  expect((await release({})).status).toBe(401);
  const released = await release({ authorization: "Bearer test-secret" });
  expect(released.status).toBe(200);
  expect(await released.json()).toEqual({ released: false });
});

test("non-JSON pair/scalar cursors like pullapart round-trip cleanly across chunks", async () => {
  const seen: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>) => {
      seen.push(cursor);
      return {
        cursor: { source: "pullapart", locationId: 3, makeId: 25 },
        status: "complete",
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "pullapart",
        day: "2026-12-13",
        runId: "pa-1",
        cursor: { source: "pullapart", locationId: 3, makeId: 24 },
      }),
    }),
  );

  expect(response.status).toBe(200);
  expect(seen).toEqual([{ source: "pullapart", locationId: 3, makeId: 24 }]);
});

test("checkpointState is persisted to snapshotStore and attached to cursor.statePath", async () => {
  const store = IngestionSnapshotStore.memory();
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    snapshotStore: store,
    fetcher: (async () => ({
      cursor: {
        source: "autorecycler",
        phase: "ario",
        yardIndex: 0,
      },
      status: "paused",
      pagesProcessed: 1,
      vehiclesProcessed: 100,
      uniqueVehicles: 100,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
      checkpointState: {
        session: {},
        pages: { yardA: { "0": { total: 250 } } },
      },
    })) as never,
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "autorecycler",
        day: "2026-12-13",
        runId: "ar-1",
      }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    cursor: { statePath: string | null };
    checkpointState?: unknown;
  };
  expect(typeof body.cursor.statePath).toBe("string");
  expect(body.checkpointState).toBeUndefined();
  const loaded = await store.load(body.cursor.statePath!);
  expect(loaded.checkpointState).toEqual({
    session: {},
    pages: { yardA: { "0": { total: 250 } } },
  });
});

test("cursor.retryAt deferrals like whitebradstreet propagate retryAfterMs", async () => {
  const retryAt = Date.now() + 120_000;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async () => ({
      cursor: {
        source: "whitebradstreet",
        phase: "start",
        rateLimit: { since: Date.now() - 1000, deferrals: 1 },
        retryAt,
      },
      status: "paused",
      pagesProcessed: 0,
      vehiclesProcessed: 0,
      uniqueVehicles: 0,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "whitebradstreet",
        day: "2026-12-14",
        runId: "wb-1",
      }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { retryAfterMs?: number };
  expect(body.retryAfterMs).toBeGreaterThan(60_000);
  expect(body.retryAfterMs).toBeLessThanOrEqual(120_000);
});

test("ProviderRefusedDeferred errors (e.g. VinPlus 429 or URG 20s timeout) return a paused cooldown checkpoint instead of HTTP 500", async () => {
  const cursor = {
    source: "pickers",
    version: 2,
    phase: "yard",
    siteCode: "pickers-texarkana",
    cursor: { source: "pickers", version: 1, phase: "start" },
  };
  const checkpointState = { marker: "preserved" };
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderRefusedDeferred({
        failure: new ProviderFailure({
          context:
            "Pickers https://inventory-search-api-581547763015.us-central1.run.app/searchVehicleHttp",
          fault: { kind: "rate-limited", status: 429, retryAfterMs: 120_000 },
        }),
        cooldown: {
          delayMs: 10 * 60_000,
          doubling: false,
          limitMs: 30 * 60_000,
        },
      });
    },
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "pickers",
        day: "2026-12-15",
        runId: "pk-1",
        cursor,
        checkpointState,
      }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    cursor: unknown;
    checkpointState?: unknown;
    retryAfterMs?: number;
  };
  expect(body.source).toBe("pickers");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.cursor).toEqual(cursor);
  expect(body.checkpointState).toEqual(checkpointState);
  expect(body.retryAfterMs).toBe(10 * 60_000);
});

test("deferrals without an explicit cooldown fall back to the 5-minute default cooldown", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider: "Littleton",
        detail: "SiteGround bot challenge.",
      });
    },
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "littleton",
        day: "2026-12-15",
        runId: "lt-1",
      }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    status: string;
    retryAfterMs?: number;
    cursor: { source: string };
  };
  expect(body.status).toBe("paused");
  expect(body.retryAfterMs).toBe(5 * 60_000);
  expect(body.cursor.source).toBe("littleton");
  expect(ProviderChunkClock.deferralOf(new Error("boom"))).toBeNull();
});

test("large chunk vehicle payloads stream in bounded batchContinuation slices", async () => {
  let fetchCalls = 0;
  const preCursor = { source: "pullapart", locationId: 3, makeId: 24 };
  const vehicles = Array.from({ length: 5 }, (_, i) => ({
    vin: `1HGCM82633A${String(i).padStart(6, "0")}`,
    locationCode: "yard-1",
  }));
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    maxVehiclesPerResponse: 2,
    fetcher: (async () => {
      fetchCalls += 1;
      return {
        cursor: { source: "pullapart", locationId: 3, makeId: 25 },
        status: "complete",
        pagesProcessed: 1,
        vehiclesProcessed: 5,
        uniqueVehicles: 5,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles,
        yards: [{ code: "yard-1", name: "Yard 1" }],
        observedVins: vehicles.map((v) => v.vin),
        restart: true,
      };
    }) as never,
  });

  const post = (payload: Record<string, unknown>) =>
    handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify(payload),
      }),
    );

  const r1 = await post({
    source: "pullapart",
    day: "2026-12-16",
    runId: "big-1",
    cursor: preCursor,
  });
  expect(r1.status).toBe(200);
  const b1 = (await r1.json()) as {
    status: string;
    terminal: boolean;
    cursor: unknown;
    vehicles: unknown[];
    yards: unknown[];
    pagesProcessed: number;
    restart?: boolean;
    batchContinuation?: { id: string; offset: number };
  };
  expect(b1.status).toBe("paused");
  expect(b1.terminal).toBe(false);
  expect(b1.cursor).toEqual(preCursor);
  expect(b1.vehicles).toEqual(vehicles.slice(0, 2));
  expect(b1.yards).toEqual([]);
  expect(b1.pagesProcessed).toBe(0);
  expect(b1.restart).toBe(true);
  expect(b1.batchContinuation?.offset).toBe(2);

  const r2 = await post({
    source: "pullapart",
    day: "2026-12-16",
    runId: "big-1",
    cursor: preCursor,
    batchContinuation: b1.batchContinuation,
  });
  expect(r2.status).toBe(200);
  const b2 = (await r2.json()) as typeof b1;
  expect(b2.status).toBe("paused");
  expect(b2.terminal).toBe(false);
  expect(b2.cursor).toEqual(preCursor);
  expect(b2.vehicles).toEqual(vehicles.slice(2, 4));
  expect(b2.restart).toBeUndefined();
  expect(b2.batchContinuation?.offset).toBe(4);

  const r3 = await post({
    source: "pullapart",
    day: "2026-12-16",
    runId: "big-1",
    cursor: preCursor,
    batchContinuation: b2.batchContinuation,
  });
  expect(r3.status).toBe(200);
  const b3 = (await r3.json()) as typeof b1 & {
    observedVins: unknown[];
    raw: number;
  };
  expect(b3.status).toBe("complete");
  expect(b3.terminal).toBe(true);
  expect(b3.cursor).toEqual({ source: "pullapart", locationId: 3, makeId: 25 });
  expect(b3.vehicles).toEqual(vehicles.slice(4, 5));
  expect(b3.yards).toEqual([{ code: "yard-1", name: "Yard 1" }]);
  expect(b3.observedVins).toHaveLength(5);
  expect(b3.pagesProcessed).toBe(1);
  expect(b3.raw).toBe(5);
  expect(b3.restart).toBeUndefined();
  expect(b3.batchContinuation).toBeUndefined();
  expect(fetchCalls).toBe(1);

  // Reusing a drained batch returns HTTP 503 so the worker retries from preFetchCursor.
  const expired = await post({
    source: "pullapart",
    day: "2026-12-16",
    runId: "big-1",
    cursor: preCursor,
    batchContinuation: b2.batchContinuation,
  });
  expect(expired.status).toBe(503);

  const invalid = await post({
    source: "pullapart",
    day: "2026-12-16",
    runId: "big-1",
    batchContinuation: { id: "", offset: -1 },
  });
  expect(invalid.status).toBe(400);
});

test("ShopifyYardProviderError with retryAt defers as paused cooldown instead of HTTP 500", async () => {
  const retryAt = Date.now() + 90_000;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ShopifyYardProviderError(
        "carsandparts",
        "request/body https://www.carsandpartshub.com/collections/donor-cars",
        new Error("received HTTP429; resume after Retry-After 90"),
        retryAt,
      );
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "carsandparts",
        day: "2026-12-17",
        runId: "cp-429",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
  };
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBeGreaterThanOrEqual(60_000);
  expect(body.retryAfterMs).toBeLessThanOrEqual(95_000);

  // Without retryAt (e.g. HTTP 403), it still fails as HTTP 500.
  const hardFail = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ShopifyYardProviderError(
        "carsandparts",
        "request/body https://www.carsandpartshub.com/collections/donor-cars",
        new Error("received HTTP403"),
        null,
      );
    },
  });
  const res500 = await hardFail(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "carsandparts",
        day: "2026-12-17",
        runId: "cp-403",
      }),
    }),
  );
  expect(res500.status).toBe(500);
});

test("previousCursor is forwarded to the fetcher on chunk 1", async () => {
  const seenPrevious: unknown[] = [];
  const previousCursor = {
    source: "six03",
    version: 1,
    phase: "complete",
  };
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (
      cursor: Record<string, unknown>,
      _row52?: unknown,
      _step?: unknown,
      _urgiis?: unknown,
      prev?: unknown,
    ) => {
      seenPrevious.push(prev);
      return {
        cursor,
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
      };
    }) as never,
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "six03",
        day: "2026-12-18",
        runId: "six03-seed-1",
        previousCursor,
      }),
    }),
  );
  expect(res.status).toBe(200);
  expect(seenPrevious).toEqual([previousCursor]);
});

test("omitted previousCursor forwards null so Cloudflare runners never query legacy Turso", async () => {
  const seenPrevious: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (
      cursor: Record<string, unknown>,
      _row52?: unknown,
      _step?: unknown,
      _urgiis?: unknown,
      prev?: unknown,
    ) => {
      seenPrevious.push(prev);
      return {
        cursor,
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
      };
    }) as never,
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "byot",
        day: "2026-12-21",
        runId: "byot-cold-1",
      }),
    }),
  );
  expect(res.status).toBe(200);
  expect(seenPrevious).toEqual([null]);
});

test("Calton mid-crawl HTTP 403 ProviderNotReadyDeferred pauses with 10-minute cooldown and diagnostic message instead of HTTP 500", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider: "Calton https://caltonautoparts.com/parts/TOYOTA/TERCEL",
        detail:
          'HTTP 403 mid-crawl rate limit or temporary refusal (server=nginx/1.28.3 (Ubuntu), wpo-cache-status=not cached, x-urg-storage=LOCAL-GP3, snippet="403 Forbidden"); backing off before resuming the last validated checkpoint.',
        cooldown: CALTON_MID_CRAWL_403_COOLDOWN,
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "calton",
        day: "2026-12-18",
        runId: "calton-403",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    errors: string[];
  };
  expect(body.source).toBe("calton");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(10 * 60_000);
  expect(body.errors).toHaveLength(1);
  expect(body.errors[0]).toContain("server=nginx/1.28.3 (Ubuntu)");
  expect(body.errors[0]).toContain("x-urg-storage=LOCAL-GP3");
  expect(body.errors[0]).toContain("403 Forbidden");
});

test("Beaver's transient ProviderNotReadyDeferred pauses with 5-minute cooldown instead of HTTP 500", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider:
          "Beaver's https://beaversgarage.hollanderstores.com/VehicleDealerShowParts/503/72768712",
        detail:
          "Transient network/origin error after 3 attempts (ECONNRESET: The socket connection was closed unexpectedly.); backing off before resuming the last validated checkpoint.",
        cooldown: BEAVERS_TRANSIENT_COOLDOWN,
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "beavers",
        day: "2026-12-19",
        runId: "beavers-econnreset",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    errors: string[];
  };
  expect(body.source).toBe("beavers");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(5 * 60_000);
  expect(body.errors).toHaveLength(1);
  expect(body.errors[0]).toContain("ECONNRESET");
});

test.each([
  {
    source: "jimsimport" as const,
    provider: "Jim's Import https://jimsimport.com/used-parts/HYUNDAI/TIBURON",
    cooldown: JIMSIMPORT_MID_CRAWL_403_COOLDOWN,
  },
  {
    source: "central" as const,
    provider: "Central https://centralautoliq.com/used-parts/NISSAN/PATHFINDER",
    cooldown: CENTRAL_MID_CRAWL_403_COOLDOWN,
  },
  {
    source: "scotts" as const,
    provider: "Scotts https://hondapartsused.com/used-parts/CHEVROLET/MALIBU",
    cooldown: SCOTTS_MID_CRAWL_403_COOLDOWN,
  },
])(
  "$source mid-crawl HTTP 403 ProviderNotReadyDeferred pauses with 10-minute cooldown and diagnostics instead of HTTP 500",
  async ({ source, provider, cooldown }) => {
    const handler = createIngestionContainerHandler({
      secret: "test-secret",
      fetcher: async () => {
        throw new ProviderNotReadyDeferred({
          provider,
          detail:
            'HTTP 403 mid-crawl rate limit or temporary refusal (server=nginx/1.28.3 (Ubuntu), x-urg-storage=LOCAL-GP3, x-amzn-errortype=AccessDeniedException, snippet="403 Forbidden"); backing off before resuming the last validated checkpoint.',
          cooldown,
        });
      },
    });

    const res = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source,
          day: "2026-12-19",
          runId: `${source}-403`,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      status: string;
      terminal: boolean;
      retryAfterMs?: number;
      errors: string[];
    };
    expect(body.source).toBe(source);
    expect(body.status).toBe("paused");
    expect(body.terminal).toBe(false);
    expect(body.retryAfterMs).toBe(10 * 60_000);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toContain("server=nginx/1.28.3 (Ubuntu)");
    expect(body.errors[0]).toContain("x-urg-storage=LOCAL-GP3");
    expect(body.errors[0]).toContain("x-amzn-errortype=AccessDeniedException");
    expect(body.errors[0]).toContain("403 Forbidden");
  },
);

test("parseIdleShutdownMs defaults to 60s and disables on zero, negative, or invalid values", () => {
  expect(parseIdleShutdownMs(undefined)).toBe(DEFAULT_IDLE_SHUTDOWN_MS);
  expect(parseIdleShutdownMs("")).toBe(DEFAULT_IDLE_SHUTDOWN_MS);
  expect(parseIdleShutdownMs("45000")).toBe(45_000);
  expect(parseIdleShutdownMs("0")).toBe(0);
  expect(parseIdleShutdownMs("-100")).toBe(0);
  expect(parseIdleShutdownMs("nope")).toBe(0);
});

test("idle shutdown tracker waits for idle duration and never fires while a chunk request is in flight", async () => {
  let clock = 1_000;
  let idleCalls = 0;
  const idleTracker = createIdleShutdownTracker({
    idleMs: 60_000,
    now: () => clock,
    onIdle: () => {
      idleCalls += 1;
    },
  });

  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    idleTracker,
    fetcher: (async (cursor: Record<string, unknown>) => {
      await fetchGate;
      return {
        cursor: { ...cursor, done: true },
        status: "complete",
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });

  const inFlight = handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "row52",
        day: "2026-12-21",
        runId: "idle-1",
      }),
    }),
  );

  // Even after 5 minutes, an in-flight chunk request must suppress idle shutdown.
  clock += 300_000;
  expect(idleTracker.checkIdle()).toBe(false);
  expect(idleCalls).toBe(0);

  releaseFetch();
  const response = await inFlight;
  expect(response.status).toBe(200);

  // Just below the 60s window after completion: still active.
  clock += 59_999;
  expect(idleTracker.checkIdle()).toBe(false);
  expect(idleCalls).toBe(0);

  // At 60s idle with zero in-flight requests: triggers once and does not repeat.
  clock += 1;
  expect(idleTracker.checkIdle()).toBe(true);
  expect(idleCalls).toBe(1);
  clock += 120_000;
  expect(idleTracker.checkIdle()).toBe(false);
  expect(idleCalls).toBe(1);
});

test("disallowedSources rejects container-only sources with HTTP 400", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    disallowedSources: new Set(["hollanderstores"]),
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-21",
        runId: "disallowed-1",
      }),
    }),
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: "Source hollanderstores requires IngestionContainer.",
  });
});

test("any source cursor over 1 MiB travels compressed and resumes; smaller cursors stay readable", async () => {
  const initial = getDurableSourceDefinition("urgiis").initialCursor;
  const large = { ...initial, evidence: "é".repeat(1024 * 1024) };
  const packed = packCursor("urgiis", large);
  if (typeof packed !== "string") throw new Error("Expected a packed cursor");
  expect(packed.length).toBeLessThan(100_000);
  expect(JSON.parse(unpackCursor(packed))).toEqual(large);
  expect(packCursor("urgiis", initial)).toBe(initial);

  // Generalized packing: Calton, BYOT, and any other source over 1 MiB also pack.
  const caltonInitial = getDurableSourceDefinition("calton").initialCursor;
  expect(packCursor("calton", caltonInitial)).toBe(caltonInitial);
  const largeCalton = { ...caltonInitial, padding: "a".repeat(1100 * 1024) };
  const packedCalton = packCursor("calton", largeCalton as never);
  if (typeof packedCalton !== "string")
    throw new Error("Expected a packed Calton cursor");
  expect(packedCalton.startsWith("gzip:")).toBe(true);
  expect(JSON.parse(unpackCursor(packedCalton))).toEqual(largeCalton);

  const byotInitial = getDurableSourceDefinition("byot").initialCursor;
  const largeByot = { ...byotInitial, padding: "b".repeat(1100 * 1024) };
  const packedByot = packCursor("byot", largeByot as never);
  if (typeof packedByot !== "string")
    throw new Error("Expected a packed BYOT cursor");
  expect(packedByot.startsWith("gzip:")).toBe(true);
  expect(JSON.parse(unpackCursor(packedByot))).toEqual(largeByot);

  // Packed previousCursor (e.g. Calton's >1 MiB terminal cursor stored in R2)
  // is unpacked before being passed to the connector on chunk 1.
  const seen: unknown[] = [];
  const seenPrevious: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (
      cursor: unknown,
      _row52?: unknown,
      _step?: unknown,
      _urgiis?: unknown,
      prev?: unknown,
    ) => {
      seen.push(cursor);
      seenPrevious.push(prev);
      throw new Error("stop");
    }) as never,
  });
  await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-23",
        runId: "packed",
        cursor: "gzip:" + gzipSync(JSON.stringify(initial)).toString("base64"),
      }),
    }),
  );
  expect(seen).toEqual([initial]);

  const packedPrev =
    "gzip:" +
    gzipSync(JSON.stringify({ source: "calton", phase: "complete", pad: "z".repeat(1100 * 1024) })).toString("base64");
  await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "calton",
        day: "2026-12-23",
        runId: "packed-prev",
        previousCursor: packedPrev,
      }),
    }),
  );
  expect(seenPrevious[1]).toEqual({
    source: "calton",
    phase: "complete",
    pad: "z".repeat(1100 * 1024),
  });
});

test("the container sends a large URG cursor compressed, and says when the request arrived", async () => {
  const large = {
    ...getDurableSourceDefinition("urgiis").initialCursor,
    evidence: "x".repeat(2 * 1024 * 1024),
  };
  let requestedAt: unknown;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (...args: unknown[]) => {
      requestedAt = args[5];
      return {
        cursor: large,
        status: "paused",
        pagesProcessed: 9,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });
  let sendBody = () => {};
  const body = new ReadableStream({
    start(controller) {
      sendBody = () => {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ source: "urgiis", day: "2026-12-23", runId: "r" }),
          ),
        );
        controller.close();
      };
    },
  });
  const before = Date.now();
  const response = handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body,
    }),
  );
  await Bun.sleep(50);
  const bodySentAt = Date.now();
  sendBody();
  const { cursor } = (await (await response).json()) as { cursor: unknown };
  if (typeof cursor !== "string") throw new Error("Expected a packed cursor");
  expect(cursor.startsWith("gzip:")).toBe(true);
  expect(JSON.parse(unpackCursor(cursor))).toEqual(large);
  // Time spent receiving the body counts.
  expect(requestedAt).toBeGreaterThanOrEqual(before);
  expect(requestedAt).toBeLessThan(bodySentAt);
});

test("a large URG cursor sent straight back is reused, and a changed one is validated again", async () => {
  // Validation refuses the extra field, so only the reused cursor can pass.
  let large = {
    ...getDurableSourceDefinition("urgiis").initialCursor,
    evidence: "x".repeat(2 * 1024 * 1024),
  };
  const seen: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: unknown) => {
      seen.push(cursor);
      return {
        cursor: large,
        status: "paused",
        pagesProcessed: 9,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });
  const step = (cursor?: unknown) =>
    handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify({
          source: "urgiis",
          day: "2026-12-23",
          runId: "r",
          cursor,
        }),
      }),
    );
  const { cursor } = (await (await step()).json()) as { cursor: unknown };
  expect((await step(cursor)).status).toBe(200);
  expect(seen[1]).toBe(large);

  const changed =
    "gzip:" +
    gzipSync(JSON.stringify({ ...large, requests: 1 })).toString("base64");
  expect((await step(changed)).status).toBe(500);
  expect(seen).toHaveLength(2);

  // A cursor over the size limit still stops the run.
  large = { ...large, evidence: "x".repeat(URGIIS_MAX_CURSOR_BYTES) };
  const oversized = (await (await step()).json()) as { cursor: unknown };
  expect((await step(oversized.cursor)).status).toBe(500);
  expect(seen).toHaveLength(3);
});

test("extracts per-yard blocked and preserved reasons and forwards warnings before packing cursors or offloading checkpointState", async () => {
  const packedUrgCursor = {
    ...getDurableSourceDefinition("urgiis").initialCursor,
    completed: [
      { code: "higgins", accepted: 1100 },
      {
        code: "norbs",
        blocked: "Norbs model page failed 3 attempts: HTTP 403",
      },
      {
        code: "stroud",
        blocked: "Stroud closing badge drift 14 exceeded limit 5",
      },
    ],
    evidence: "x".repeat(2 * 1024 * 1024),
  };

  const urgHandler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async () => ({
      cursor: packedUrgCursor,
      status: "paused",
      pagesProcessed: 4,
      vehiclesProcessed: 0,
      uniqueVehicles: 0,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      warnings: ["Norbs blocked on model page", "Norbs blocked on model page"],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const urgRes = await urgHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-24",
        runId: "urg-1",
      }),
    }),
  );
  expect(urgRes.status).toBe(200);
  const urgBody = (await urgRes.json()) as {
    cursor: unknown;
    warnings?: string[];
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  expect(
    typeof urgBody.cursor === "string" && urgBody.cursor.startsWith("gzip:"),
  ).toBe(true);
  expect(urgBody.warnings).toEqual(["Norbs blocked on model page"]);
  expect(urgBody.yardIssues).toEqual([
    {
      code: "norbs",
      disposition: "blocked",
      reason: "Norbs model page failed 3 attempts: HTTP 403",
    },
    {
      code: "stroud",
      disposition: "blocked",
      reason: "Stroud closing badge drift 14 exceeded limit 5",
    },
  ]);

  const hollanderStore = IngestionSnapshotStore.memory();
  const hollanderHandler = createIngestionContainerHandler({
    secret: "test-secret",
    snapshotStore: hollanderStore,
    fetcher: (async () => ({
      cursor: {
        ...getDurableSourceDefinition("hollanderstores").initialCursor,
        phase: "complete",
        requests: 10,
        checksum: "deadbeef",
        preserved: ["standard"],
        statePath: null,
      },
      checkpointState: {
        preserved: [
          {
            code: "standard",
            reason: "Closing census drifted beyond tolerance",
          },
        ],
      },
      status: "complete",
      pagesProcessed: 1,
      vehiclesProcessed: 10,
      uniqueVehicles: 10,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      warnings: ["Preserved standard yard"],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const hollanderRes = await hollanderHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-24",
        runId: "hollander-1",
      }),
    }),
  );
  expect(hollanderRes.status).toBe(200);
  const hollanderBody = (await hollanderRes.json()) as {
    checkpointState?: unknown;
    warnings?: string[];
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  // checkpointState was offloaded to snapshotStore, yet yardIssues survived on the response.
  expect(hollanderBody.checkpointState).toBeUndefined();
  expect(hollanderBody.warnings).toEqual(["Preserved standard yard"]);
  expect(hollanderBody.yardIssues).toEqual([
    {
      code: "standard",
      disposition: "preserved",
      reason: "Closing census drifted beyond tolerance",
    },
  ]);
});

test("handleChunkRequest includes structured deferral diagnostics (status, retryAfter, elapsedMs, kind) for both page-0 deferrals and mid-chunk pausedWait", async () => {
  // 1. Page-0 timeout deferral (transient)
  const timeoutHandler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderRefusedDeferred({
        failure: new ProviderFailure({
          context: "Calton https://caltonautoparts.com/parts/HONDA/ACCORD",
          fault: { kind: "timeout", afterMs: 30_000 },
        }),
        cooldown: { delayMs: 300_000, doubling: true, limitMs: 900_000 },
        diagnostic: {
          status: "timeout",
          retryAfter: null,
          elapsedMs: 30_000,
        },
      });
    },
  });

  const timeoutRes = await timeoutHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "calton",
        day: "2026-12-24",
        runId: "calton-timeout-1",
      }),
    }),
  );
  expect(timeoutRes.status).toBe(200);
  const timeoutBody = (await timeoutRes.json()) as {
    status: string;
    retryAfterMs?: number;
    errors: string[];
    deferral?: {
      status: number | "timeout";
      retryAfter: string | null;
      elapsedMs: number;
      kind?: string;
    };
  };
  expect(timeoutBody.status).toBe("paused");
  expect(timeoutBody.retryAfterMs).toBe(300_000);
  expect(timeoutBody.deferral).toMatchObject({
    status: "timeout",
    retryAfter: null,
    elapsedMs: 30_000,
    kind: "transient",
  });

  // 2. Mid-chunk pausedWait deferral (e.g. chunk advanced 1 page then hit 503 with Retry-After)
  const pausedWaitHandler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async () => ({
      cursor: getDurableSourceDefinition("calton").initialCursor,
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
      pausedWait: {
        message: "Calton answered HTTP 503",
        cooldown: {
          delayMs: 300_000,
          doubling: true,
          limitMs: 900_000,
          retryAfterMs: 120_000,
        },
        diagnostic: {
          status: 503,
          retryAfter: "120",
          elapsedMs: 412,
        },
        kind: "transient",
      },
    })) as never,
  });

  const pausedWaitRes = await pausedWaitHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "calton",
        day: "2026-12-24",
        runId: "calton-pausedwait-1",
      }),
    }),
  );
  expect(pausedWaitRes.status).toBe(200);
  const pausedWaitBody = (await pausedWaitRes.json()) as {
    status: string;
    retryAfterMs?: number;
    warnings?: string[];
    deferral?: {
      status: number | "timeout";
      retryAfter: string | null;
      elapsedMs: number;
      kind?: string;
    };
  };
  expect(pausedWaitBody.status).toBe("paused");
  expect(pausedWaitBody.retryAfterMs).toBe(300_000);
  expect(pausedWaitBody.deferral).toMatchObject({
    status: 503,
    retryAfter: "120",
    elapsedMs: 412,
    kind: "transient",
  });
  expect(pausedWaitBody.warnings?.some((w) => w.includes("status=503"))).toBe(
    true,
  );
});

test("chunk work-allowance deferral resumes after 15s (not 5m refusal cooldown) with transient diagnostic", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderTurnDeferred({
        host: "leblancsauto.hollanderstores.com",
        stage: "allowance",
        elapsedMs: 41_000,
        queuedMs: 0,
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "hollander-allowance-1",
      }),
    }),
  );

  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    errors: string[];
    deferral?: {
      status: number | "timeout";
      retryAfter: string | null;
      elapsedMs: number;
      kind?: string;
      message?: string;
    };
  };
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(15_000);
  expect(body.deferral).toMatchObject({
    status: "timeout",
    retryAfter: null,
    elapsedMs: 41_000,
    kind: "transient",
  });
  expect(body.deferral?.message).toContain(
    "could not end within this chunk's remaining work allowance",
  );
});

test("Weber Brothers single-page 25s timeout returns short 60s transient deferral (not 5m untagged refusal)", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      throw new ProviderNotReadyDeferred({
        provider: "Weber Brothers",
        detail:
          "https://weberbrothersauto.com/vehicles/page/7/?perpage=36 did not finish within 25 seconds.",
        cooldown: WEBERBROTHERS_TRANSIENT_COOLDOWN,
        kind: "transient",
        diagnostic: {
          status: "timeout",
          retryAfter: null,
          elapsedMs: 25_000,
        },
      });
    },
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "weberbrothers",
        day: "2026-12-27",
        runId: "weber-timeout-1",
      }),
    }),
  );

  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    status: string;
    terminal: boolean;
    retryAfterMs?: number;
    deferral?: {
      status: number | "timeout";
      retryAfter: string | null;
      elapsedMs: number;
      kind?: string;
      message?: string;
    };
  };
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.retryAfterMs).toBe(60_000);
  expect(body.deferral).toMatchObject({
    status: "timeout",
    retryAfter: null,
    elapsedMs: 25_000,
    kind: "transient",
  });
});

test("extractChunkYardIssues handles Hollander string[] cursor.preserved and prefers detailed checkpointState reasons", () => {
  // Durable cursor only (e.g. deferred/offloaded chunk where checkpointState is absent):
  expect(
    extractChunkYardIssues(
      { source: "hollanderstores", preserved: ["strickerauto", "bandmauto"] },
      undefined,
    ),
  ).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason:
        "Yard preserved by connector (detailed reason stored in checkpoint snapshot).",
    },
    {
      code: "bandmauto",
      disposition: "preserved",
      reason:
        "Yard preserved by connector (detailed reason stored in checkpoint snapshot).",
    },
  ]);

  // Durable cursor string[] + in-memory checkpointState { code, reason } objects:
  expect(
    extractChunkYardIssues(
      { source: "hollanderstores", preserved: ["strickerauto", "bandmauto"] },
      {
        preserved: [
          {
            code: "strickerauto",
            reason:
              "strickerauto closing census changed surviving vehicle fields or order",
          },
        ],
      },
    ),
  ).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason:
        "strickerauto closing census changed surviving vehicle fields or order",
    },
    {
      code: "bandmauto",
      disposition: "preserved",
      reason:
        "Yard preserved by connector (detailed reason stored in checkpoint snapshot).",
    },
  ]);
});

test("handleChunkRequest extracts Hollander preserved yardIssues from checkpointState before offloading to snapshotStore", async () => {
  const store = IngestionSnapshotStore.memory();
  const initialCursor = getDurableSourceDefinition("hollanderstores").initialCursor;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    snapshotStore: store,
    fetcher: (async () => ({
      cursor: {
        ...initialCursor,
        phase: "complete",
        requests: 142,
        checksum: "a1b2c3d4",
        preserved: ["strickerauto"],
        statePath: null,
      },
      checkpointState: {
        preserved: [
          {
            code: "strickerauto",
            reason: "strickerauto closing census drift exceeded bound",
          },
        ],
      },
      status: "complete",
      pagesProcessed: 1,
      vehiclesProcessed: 100,
      uniqueVehicles: 100,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "hs-preserved-diag",
      }),
    }),
  );

  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    checkpointState?: unknown;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  // checkpointState was offloaded to snapshotStore, yet yardIssues captured the detailed reason.
  expect(body.checkpointState).toBeUndefined();
  expect(body.yardIssues).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason: "strickerauto closing census drift exceeded bound",
    },
  ]);
});

test("autorecycler closing ario-read transition omits statePath on returned cursor and still persists R2 checkpointState", async () => {
  const previousBlobToken = process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  try {
    const arioState = {
      version: 1,
      yards: { "test-yard": { count: 42 } },
      changedYards: {},
    };
    const freshness = {
      asOf: Date.parse("2026-12-27T01:00:00Z"),
      legacy: {},
      eligibleYards: ["AR-1"],
      preservedYards: [],
    };
    const handler = createIngestionContainerHandler({
      secret: "test-secret",
      fetcher: (async (
        cursor: Record<string, unknown>,
        _r?: unknown,
        _d?: unknown,
        _u?: unknown,
        _p?: unknown,
        _t?: unknown,
        runtimeOptions?: {
          loadCheckpointState?: (path: string) => Promise<unknown>;
        },
      ) => {
        if (cursor.phase === "ario-read") {
          // Exact real AutoRecycler closing ario-read transition: phase "ario"
          // omits optional `statePath` until the container persists checkpointState.
          return {
            source: "autorecycler",
            status: "paused",
            cursor: {
              source: "autorecycler",
              phase: "ario",
              yardIndex: 0,
              freshness,
            },
            checkpointState: arioState,
            pagesProcessed: 1,
            vehiclesProcessed: 0,
            uniqueVehicles: 0,
            duplicateVehicles: 0,
            rejectedVehicles: 0,
            errors: [],
            vehicles: [],
            yards: [],
            observedVins: [],
          };
        }
        // Next chunk (phase "ario") MUST receive cursor.statePath and load
        // the exact checkpointState through runtimeOptions.loadCheckpointState.
        if (typeof cursor.statePath !== "string" || !cursor.statePath) {
          throw new Error(
            "Ario checkpoint predates grouped enumeration; start a new ingestion run",
          );
        }
        const loaded = await runtimeOptions?.loadCheckpointState?.(
          cursor.statePath,
        );
        expect(loaded).toEqual(arioState);
        return {
          source: "autorecycler",
          status: "complete",
          cursor: {
            source: "autorecycler",
            phase: "complete",
            freshness,
          },
          pagesProcessed: 1,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }) as never,
    });

    const firstRes = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "autorecycler",
          day: "2026-12-27",
          runId: "cf-autorecycler-2026-12-27-repro",
          cursor: {
            source: "autorecycler",
            phase: "ario-read",
            offset: 100,
            closing: true,
            statePath:
              "checkpoint-state/v1/autorecycler/cf-autorecycler-2026-12-27-repro/prev.json.gz",
            freshness,
          },
        }),
      }),
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      cursor: { phase: string; statePath?: string };
      checkpointStatePath?: string;
      checkpointState?: unknown;
    };
    expect(firstBody.cursor.phase).toBe("ario");
    expect(firstBody.checkpointStatePath).toMatch(
      /^checkpoint-state\/v1\/autorecycler\/cf-autorecycler-2026-12-27-repro\/[a-f0-9-]+\.json\.gz$/,
    );
    expect(firstBody.cursor.statePath).toBe(firstBody.checkpointStatePath);
    expect(typeof firstBody.checkpointState).toBe("string");

    const secondRes = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "autorecycler",
          day: "2026-12-27",
          runId: "cf-autorecycler-2026-12-27-repro",
          cursor: firstBody.cursor,
          checkpointStatePath: firstBody.checkpointStatePath,
          checkpointState: firstBody.checkpointState,
        }),
      }),
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as {
      status: string;
      terminal: boolean;
    };
    expect(secondBody.status).toBe("complete");
    expect(secondBody.terminal).toBe(true);
  } finally {
    if (previousBlobToken !== undefined) {
      process.env.BLOB_READ_WRITE_TOKEN = previousBlobToken;
    }
  }
});

test("a finished run's checkpointState moves out of the 7-day expiry prefix", async () => {
  const { UrgiisRunCursor } = await import(
    "../../src/server/ingestion/urgiis-run-cursor"
  );
  const { URGIIS_TENANTS } = await import(
    "../../src/server/ingestion/urgiis-configuration"
  );
  const census = { version: 1, tenants: [{ code: "eagle", acceptedAt: 1 }] };
  const runId = "cf-urgiis-2026-12-27-finish";
  const statePath = `checkpoint-state/v1/urgiis/${runId}/state.json.gz`;
  const run = {
    startedAt: 3000,
    runKind: "incremental" as const,
    asOf: 3000,
    statePath,
    stateHash: "abc12345",
    requests: 1,
    bytes: 100,
    active: [],
  };
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    // The last chunk changes no state, so its cursor keeps the expiring path.
    fetcher: (async (
      cursor: { statePath?: string },
      _r?: unknown,
      _d?: unknown,
      _u?: unknown,
      _p?: unknown,
      _t?: unknown,
      runtimeOptions?: {
        loadCheckpointState?: (path: string) => Promise<unknown>;
      },
    ) => {
      expect(
        await runtimeOptions?.loadCheckpointState?.(cursor.statePath ?? ""),
      ).toEqual(census);
      return {
        source: "urgiis",
        status: "complete",
        cursor: UrgiisRunCursor.checkpoint(
          {
            ...run,
            completed: URGIIS_TENANTS.map((t) => ({
              code: t.code,
              accepted: t.minimumInventory,
            })),
            emitted: URGIIS_TENANTS.length,
          },
          URGIIS_TENANTS,
        ),
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });

  const checkpointState = packCheckpointState(census);
  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-27",
        runId,
        cursor: UrgiisRunCursor.checkpoint(
          { ...run, completed: [], emitted: 0 },
          URGIIS_TENANTS,
        ),
        checkpointStatePath: statePath,
        checkpointState,
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    terminal: boolean;
    cursor: { statePath: string };
    checkpointStatePath?: string;
    checkpointState?: unknown;
  };
  expect(body.terminal).toBe(true);
  expect(body.checkpointStatePath).toMatch(
    /^terminal-checkpoint-state\/v1\/urgiis\/cf-urgiis-2026-12-27-finish\/[a-f0-9-]+\.json\.gz$/,
  );
  expect(body.cursor.statePath).toBe(body.checkpointStatePath ?? "");
  expect(body.checkpointState).toBe(checkpointState);
});

test("a checkpointState the Worker did not send is refused, never read from Blob storage", async () => {
  const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_test";
  const refusals: string[] = [];
  try {
    await handleChunkRequest(
      { source: "urgiis", day: "2026-12-27", runId: "cf-urgiis-no-state" },
      async (_cursor, _r, _d, _u, _p, _t, options) => {
        for (const path of [
          "ingestion-runs/old/urgiis/checkpoint-state/state.json.gz",
          "checkpoint-state/v1/urgiis/lost/state.json.gz",
        ])
          await options?.loadCheckpointState?.(path).catch((error: unknown) => {
            refusals.push(String(error));
          });
        throw new Error("stop after loading");
      },
    ).catch(() => {});
  } finally {
    if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
  }
  expect(refusals).toEqual([
    expect.stringContaining("was not sent with this chunk"),
    expect.stringContaining("was not sent with this chunk"),
  ]);
});

test("container always sends explicit checkpointStatePath alongside packed gzip cursors even when checkpointState is unchanged", async () => {
  const existingPath =
    "checkpoint-state/v1/autorecycler/cf-ar-packed/00000000-0001.json.gz";
  const bigFreshness = {
    asOf: Date.parse("2026-12-27T01:00:00Z"),
    legacy: Object.fromEntries(
      Array.from({ length: 12_000 }, (_, i) => [
        `yard-${i}`,
        { lastSeenAt: 1798310000000, pad: "x".repeat(80) },
      ]),
    ),
    eligibleYards: ["AR-1"],
    preservedYards: [],
  };

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>) => ({
      source: "autorecycler",
      status: "paused",
      cursor: {
        ...cursor,
        source: "autorecycler",
        phase: "ario",
        yardIndex: 1,
        statePath: existingPath,
        freshness: bigFreshness,
      },
      pagesProcessed: 1,
      vehiclesProcessed: 0,
      uniqueVehicles: 0,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "autorecycler",
        day: "2026-12-27",
        runId: "cf-ar-packed",
        checkpointStatePath: existingPath,
        checkpointState: "gzip:H4sIAAAAAAAA",
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    cursor: unknown;
    checkpointStatePath?: string;
    checkpointState?: unknown;
  };
  // Cursor exceeded 1 MiB and was gzip-packed; container MUST still send
  // checkpointStatePath explicitly so the Worker never gunzips the cursor.
  expect(typeof body.cursor).toBe("string");
  expect((body.cursor as string).startsWith("gzip:")).toBe(true);
  expect(body.checkpointStatePath).toBe(existingPath);
  expect(body.checkpointState).toBeUndefined();
});

test("Hollander packed R2 checkpointState preserves detailed preserved-yard yardIssues on normal, unchanged, and deferred chunks", async () => {
  const initialCursor = getDurableSourceDefinition("hollanderstores").initialCursor;
  const detailedReason =
    "strickerauto closing census drift exceeded bound (count 42 vs 1100)";
  const hollanderState = {
    version: 1,
    yards: {},
    preserved: [{ code: "strickerauto", reason: detailedReason }],
  };
  const packedState = packCheckpointState(hollanderState);
  const statePath =
    "checkpoint-state/v1/hollanderstores/cf-hol-packed/00000000-0001.json.gz";

  // 1. Deferral while carrying a packed "gzip:..." checkpointState (NOT yet cached
  //    in this process!) MUST still unpack and extract the detailed preserved reason.
  const deferralHandler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async () => {
      throw new ProviderTurnDeferred({
        host: "strickerauto.hollanderstores.com",
        stage: "allowance",
        elapsedMs: 12_000,
        queuedMs: 0,
      });
    }) as never,
  });

  const deferredRes = await deferralHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "cf-hol-packed",
        cursor: {
          ...initialCursor,
          phase: "opening",
          requests: 5,
          checksum: "a1b2c3d4",
          statePath,
          preserved: ["strickerauto"],
        },
        checkpointStatePath: statePath,
        checkpointState: packedState,
      }),
    }),
  );
  expect(deferredRes.status).toBe(200);
  const deferredBody = (await deferredRes.json()) as {
    status: string;
    checkpointStatePath?: string;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  expect(deferredBody.status).toBe("paused");
  expect(deferredBody.checkpointStatePath).toBe(statePath);
  expect(deferredBody.yardIssues).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason: detailedReason,
    },
  ]);

  // 2. Normal R2 offload chunk packs checkpointState into a "gzip:..." string while
  //    extracting detailed yardIssues BEFORE packing, and a follow-up chunk carrying
  //    the unchanged statePath still surfaces the detailed reason.
  let step = 0;
  const normalHandler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>) => {
      step += 1;
      if (step === 1) {
        return {
          source: "hollanderstores",
          status: "paused",
          cursor: {
            ...cursor,
            phase: "closing",
            requests: 50,
            checksum: "a1b2c3d4",
            statePath: null,
            preserved: ["strickerauto"],
          },
          checkpointState: hollanderState,
          pagesProcessed: 1,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }
      return {
        source: "hollanderstores",
        status: "complete",
        cursor: {
          ...cursor,
          phase: "complete",
          requests: 100,
          checksum: "a1b2c3d4",
          preserved: ["strickerauto"],
        },
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });

  const res1 = await normalHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "cf-hol-packed-2",
      }),
    }),
  );
  expect(res1.status).toBe(200);
  const body1 = (await res1.json()) as {
    cursor: { statePath?: string; preserved?: string[] };
    checkpointStatePath?: string;
    checkpointState?: unknown;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  expect(typeof body1.checkpointState).toBe("string");
  expect((body1.checkpointState as string).startsWith("gzip:")).toBe(true);
  expect(body1.checkpointStatePath).toMatch(
    /^checkpoint-state\/v1\/hollanderstores\/cf-hol-packed-2\/[a-f0-9-]+\.json\.gz$/,
  );
  expect(body1.yardIssues).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason: detailedReason,
    },
  ]);

  const res2 = await normalHandler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "hollanderstores",
        day: "2026-12-27",
        runId: "cf-hol-packed-2",
        cursor: body1.cursor,
        checkpointStatePath: body1.checkpointStatePath,
        checkpointState: body1.checkpointState,
      }),
    }),
  );
  expect(res2.status).toBe(200);
  const body2 = (await res2.json()) as {
    terminal: boolean;
    checkpointStatePath?: string;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  expect(body2.terminal).toBe(true);
  expect(body2.checkpointStatePath).toMatch(
    /^terminal-checkpoint-state\/v1\/hollanderstores\/cf-hol-packed-2\/[a-f0-9-]+\.json\.gz$/,
  );
  expect(body2.yardIssues).toEqual([
    {
      code: "strickerauto",
      disposition: "preserved",
      reason: detailedReason,
    },
  ]);
});

function buildLargePickersCoverageCursor(rowCount: number): PickersCoverageCursor {
  const makes = ["FORD", "CHEVY"];
  const ownerHash = "1".repeat(64);
  const appHash = "2".repeat(64);
  const configHash = "3".repeat(64);
  const scopeHash = pickersScopeHash({
    siteCode: "pickers-texarkana",
    ownerHash,
    appHash,
    configHash,
    makes,
  });
  const largeLiteral = Array.from({ length: 8 }, (_, idx) =>
    `${idx}-${"a".repeat(2040)}`,
  );
  const native: PickersNativeRow[] = Array.from({ length: rowCount }, (_, i) => ({
    stock: `STK${String(100_000 + i).padStart(6, "0")}`,
    provenanceHash: pickersHash({ row: i }),
    makeIndex: 0,
    ordinal: i,
    year: 2015,
    make: "FORD",
    model: `F150-${i}`,
    color: ["literal", largeLiteral],
    reference: ["literal", largeLiteral],
    row: ["literal", largeLiteral],
    date: ["literal", largeLiteral],
    image: ["literal", largeLiteral],
  }));
  const baseState: PickersState = {
    siteCode: "pickers-texarkana",
    scopeHash,
    ownerHash,
    appHash,
    configHash,
    makes,
    pairs: [],
    native,
    entries: [],
    missing: [],
    receipts: [],
    guards: [
      { kind: "owner", atControl: 0, bodyHash: ownerHash, bytes: 100, semanticHash: ownerHash },
      { kind: "app", atControl: 0, bodyHash: appHash, bytes: 100, semanticHash: appHash },
      { kind: "inventory", atControl: 0, bodyHash: "4".repeat(64), bytes: 100, semanticHash: pickersHash(makes) },
      { kind: "config", atControl: 0, bodyHash: configHash, bytes: 100, semanticHash: configHash },
    ],
    requests: 5,
    bytes: 500,
    rawSelectorOccurrences: 0,
    queryOverlapOccurrences: 0,
  };
  const openingReceipt = pickersReceipt(baseState, {
    kind: "opening",
    index: 0,
    payloadHash: pickersHash(pickersPayload("opening", 0, baseState)),
    bodyHash: "5".repeat(64),
    bytes: 100,
    members: native.map((row) => ({ stock: row.stock, hash: pickersHash(row) })),
    own: [],
    newStocks: native.length,
    overlap: 0,
  });
  const inner = PickersCursor.checkpoint("native-opening", 1, {
    ...baseState,
    receipts: [openingReceipt],
  });
  return {
    source: "pickers",
    version: 2,
    phase: "yard",
    siteCode: "pickers-texarkana",
    cursor: inner,
  };
}

test("packCursor packs canonical serialized wire so pickers cursors over 1 MiB raw round-trip on cold containers", async () => {
  const largePickers = buildLargePickersCoverageCursor(16);
  const rawBytes = Buffer.byteLength(JSON.stringify(largePickers));
  expect(rawBytes).toBeGreaterThan(PICKERS_MAX_CURSOR_BYTES);
  const canonicalWire = PickersCoverageCursor.serialize(largePickers);
  expect(Buffer.byteLength(canonicalWire)).toBeLessThanOrEqual(
    PICKERS_MAX_CURSOR_BYTES,
  );

  const packed = packCursor("pickers", largePickers);
  if (typeof packed !== "string") {
    throw new Error("Expected packed gzip string for >1 MiB raw pickers cursor");
  }
  expect(packed.startsWith("gzip:")).toBe(true);
  expect(parseDurableSourceCursor("pickers", unpackCursor(packed))).toEqual(
    largePickers,
  );
  expect(unpackCursor(packed)).toBe(canonicalWire);

  // Full container round-trip: Chunk 1 returns largePickers -> Chunk 2 resumes
  // warm (lastPacked hit) -> Chunk 3 resumes cold (lastPacked cache miss).
  const seenCursors: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: unknown) => {
      seenCursors.push(cursor);
      return {
        cursor:
          seenCursors.length === 1
            ? largePickers
            : PickersCoverageCursor.initial,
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
      };
    }) as never,
  });

  const post = (cursor?: unknown) =>
    handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "pickers",
          day: "2026-12-27",
          runId: "pk-cold-resume",
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      }),
    );

  const res1 = await post();
  expect(res1.status).toBe(200);
  const body1 = (await res1.json()) as { cursor: unknown };
  expect(typeof body1.cursor).toBe("string");
  expect((body1.cursor as string).startsWith("gzip:")).toBe(true);

  // Warm container resume (lastPacked hit).
  const resWarm = await post(body1.cursor);
  expect(resWarm.status).toBe(200);
  expect(seenCursors[1]).toBe(largePickers);

  // Evict lastPacked to simulate a fresh cold container (Attempt 8).
  const caltonInitial = getDurableSourceDefinition("calton").initialCursor;
  packCursor("calton", {
    ...caltonInitial,
    padding: "x".repeat(PICKERS_MAX_CURSOR_BYTES + 1),
  } as never);

  const resCold = await post(body1.cursor);
  expect(resCold.status).toBe(200);
  expect(seenCursors[2]).not.toBe(largePickers);
  expect(seenCursors[2]).toEqual(largePickers);
  expect(seenCursors[2]).toEqual(seenCursors[1]);

  // An invalid/oversized pickers cursor (>1 MiB raw that fails canonical
  // serialization) must NEVER be cached in lastPacked for warm reuse.
  if (largePickers.version !== 2 || largePickers.phase !== "yard") {
    throw new Error("Expected v2 yard pickers cursor");
  }
  const invalidLargePickers: PickersCoverageCursor = {
    ...largePickers,
    cursor: {
      ...largePickers.cursor,
      progressHash: "0".repeat(64),
    } as PickersCursor,
  };
  const packedInvalid = packCursor("pickers", invalidLargePickers);
  if (typeof packedInvalid !== "string") {
    throw new Error("Expected packed gzip string for invalid large cursor");
  }
  const resInvalid = await post(packedInvalid);
  expect(resInvalid.status).toBe(500);
  expect(seenCursors).toHaveLength(3);
});

test("unpackPreviousCursor decodes canonical-wire packed previousCursor through the source codec so stripped source fields are restored", async () => {
  const largePickers = buildLargePickersCoverageCursor(16);
  const packedPrevious = packCursor("pickers", largePickers);
  if (typeof packedPrevious !== "string") {
    throw new Error("Expected packed gzip string");
  }

  const seenPrevious: unknown[] = [];
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (
      cursor: unknown,
      _r?: unknown,
      _d?: unknown,
      _u?: unknown,
      prev?: unknown,
    ) => {
      seenPrevious.push(prev);
      return {
        cursor,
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
      };
    }) as never,
  });

  const res = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "pickers",
        day: "2026-12-27",
        runId: "pk-prev-packed",
        previousCursor: packedPrevious,
      }),
    }),
  );
  expect(res.status).toBe(200);
  expect(seenPrevious).toEqual([largePickers]);
});

test("urgiis preservedModels and yardIssues round-trip cleanly through R2 gzip checkpointState and terminal promotion", async () => {
  const { UrgiisRunCursor } = await import(
    "../../src/server/ingestion/urgiis-run-cursor"
  );
  const { URGIIS_TENANTS } = await import(
    "../../src/server/ingestion/urgiis-configuration"
  );
  const blockedReason =
    "IIS norbs blocked after opening pages; Retry models (1): https://norbsauto.com/parts/CHEVROLET/EQUINOX (badge=42, readAt=2026-12-27T01:00:00.000Z).";
  const censusState = {
    version: 1,
    tenants: [],
  };

  let chunkCalls = 0;
  let loadedStateOnNextRun: unknown = null;

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (
      rawCursor: unknown,
      _a: unknown,
      _b: unknown,
      _c: unknown,
      previousCursor: unknown,
      _requestedAt: unknown,
      runtimeOptions?: {
        loadCheckpointState?: (path: string) => Promise<unknown>;
      },
    ) => {
      chunkCalls += 1;
      if (chunkCalls === 1) {
        return {
          source: "urgiis",
          status: "paused",
          cursor: UrgiisRunCursor.checkpoint(
            {
              startedAt: 1000,
              runKind: "incremental",
              asOf: 2000,
              statePath: null,
              stateHash: "hash-mid-1",
              requests: 2,
              bytes: 200,
              completed: [{ code: "norbs", blocked: blockedReason }],
              emitted: 0,
              active: [],
            },
            URGIIS_TENANTS,
          ),
          checkpointState: censusState,
          pagesProcessed: 2,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }
      if (chunkCalls === 2) {
        const cursor = rawCursor as { statePath?: string };
        expect(typeof cursor.statePath).toBe("string");
        expect(cursor.statePath?.startsWith("checkpoint-state/v1/")).toBe(true);
        const loaded = await runtimeOptions?.loadCheckpointState?.(
          cursor.statePath as string,
        );
        expect(loaded).toEqual(censusState);
        return {
          source: "urgiis",
          status: "complete",
          cursor: UrgiisRunCursor.checkpoint(
            {
              startedAt: 1000,
              runKind: "incremental",
              asOf: 3000,
              statePath: cursor.statePath as string,
              stateHash: "hash-term-1",
              requests: 4,
              bytes: 400,
              completed: URGIIS_TENANTS.map((t) =>
                t.code === "norbs"
                  ? { code: t.code, blocked: blockedReason }
                  : t.code === "fitz"
                    ? {
                        code: t.code,
                        accepted: t.minimumInventory,
                        unreadableModels: ["CHEVROLET/EQUINOX"],
                        readModels: [{ make: "Honda", model: "Civic" }],
                      }
                    : { code: t.code, accepted: t.minimumInventory },
              ),
              emitted: URGIIS_TENANTS.length,
              active: [],
            },
            URGIIS_TENANTS,
          ),
          pagesProcessed: 2,
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
          errors: [],
          vehicles: [],
          yards: [],
          observedVins: [],
        };
      }
      // Next run: receives previousCursor + promoted terminal-checkpoint-state/v1/ packed gzip state.
      const prev = previousCursor as { statePath?: string };
      expect(typeof prev.statePath).toBe("string");
      expect(
        prev.statePath?.startsWith("terminal-checkpoint-state/v1/"),
      ).toBe(true);
      loadedStateOnNextRun =
        await runtimeOptions?.loadCheckpointState?.(prev.statePath as string);
      return {
        source: "urgiis",
        status: "paused",
        cursor: UrgiisRunCursor.checkpoint(
          {
            startedAt: 4000,
            runKind: "incremental",
            asOf: 5000,
            statePath: prev.statePath as string,
            stateHash: "hash-term-1",
            requests: 1,
            bytes: 100,
            completed: [],
            emitted: 0,
            active: [],
          },
          URGIIS_TENANTS,
        ),
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
      };
    }) as never,
  });

  const res1 = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-27",
        runId: "cf-urgiis-r2-preserved-1",
      }),
    }),
  );
  expect(res1.status).toBe(200);
  const body1 = (await res1.json()) as {
    cursor: unknown;
    checkpointStatePath?: string;
    checkpointState?: string;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
  };
  expect(body1.checkpointStatePath).toMatch(
    /^checkpoint-state\/v1\/urgiis\/cf-urgiis-r2-preserved-1\/[a-f0-9-]+\.json\.gz$/,
  );
  expect(body1.checkpointState?.startsWith("gzip:")).toBe(true);
  expect(body1.yardIssues).toEqual([
    {
      code: "norbs",
      disposition: "blocked",
      reason: blockedReason,
    },
  ]);

  const res2 = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-27",
        runId: "cf-urgiis-r2-preserved-1",
        cursor: body1.cursor,
        checkpointStatePath: body1.checkpointStatePath,
        checkpointState: body1.checkpointState,
      }),
    }),
  );
  expect(res2.status).toBe(200);
  const body2 = (await res2.json()) as {
    terminal: boolean;
    cursor: unknown;
    checkpointStatePath?: string;
    checkpointState?: string;
    yardIssues?: Array<{ code: string; disposition: string; reason: string }>;
    preservedModels?: Array<{
      code: string;
      unreadableModels: string[];
      readModels: Array<{ make: string; model: string }>;
    }>;
  };
  expect(body2.terminal).toBe(true);
  expect(body2.checkpointStatePath).toMatch(
    /^terminal-checkpoint-state\/v1\/urgiis\/cf-urgiis-r2-preserved-1\/[a-f0-9-]+\.json\.gz$/,
  );
  expect(body2.checkpointState?.startsWith("gzip:")).toBe(true);
  expect(body2.yardIssues).toEqual([
    {
      code: "norbs",
      disposition: "blocked",
      reason: blockedReason,
    },
  ]);
  expect(body2.preservedModels).toEqual([
    {
      code: "fitz",
      unreadableModels: ["CHEVROLET/EQUINOX"],
      readModels: [{ make: "Honda", model: "Civic" }],
    },
  ]);

  // Simulate next day's run passing promoted terminal cursor + packed R2 checkpointState.
  const res3 = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        day: "2026-12-28",
        runId: "cf-urgiis-r2-preserved-2",
        previousCursor: body2.cursor,
        checkpointStatePath: body2.checkpointStatePath,
        checkpointState: body2.checkpointState,
      }),
    }),
  );
  expect(res3.status).toBe(200);
  expect(loadedStateOnNextRun).toEqual(censusState);
});

test("SIGTERM preserves legacy behavior (does not exit without autonomous run) and drains autonomous + legacy + pendingBatches + stopServer before exiting", async () => {
  // 1. Pure legacy container: SIGTERM must NOT exit while or after handling legacy requests.
  {
    let releaseChunk!: () => void;
    let chunkEntered!: () => void;
    const entered = new Promise<void>((r) => {
      chunkEntered = r;
    });
    const gate = new Promise<void>((r) => {
      releaseChunk = r;
    });
    let sigtermHandler:
      | ((timeoutMs?: number, legacyTimeoutMs?: number) => Promise<void>)
      | null = null;
    const exitCodes: number[] = [];

    const fetch = createIngestionContainerHandler({
      secret: "test-secret",
      registerSigterm: (h) => {
        sigtermHandler = h;
      },
      exit: (code) => {
        exitCodes.push(code);
      },
      fetcher: (async (cursor: Record<string, unknown>) => {
        chunkEntered();
        await gate;
        return {
          status: "complete",
          cursor,
          pagesProcessed: 1,
          vehiclesProcessed: 1,
          uniqueVehicles: 1,
          rejectedVehicles: 0,
          duplicateVehicles: 0,
          vehicles: [
            {
              source: "aero",
              vin: "1HGCM82633A004352",
              locationCode: "aero-main",
              year: 2010,
              make: "Honda",
              model: "Accord",
              raw: {},
            },
          ],
          yards: [{ source: "aero", code: "aero-main", name: "Aero" }],
          observedVins: ["1HGCM82633A004352"],
          errors: [],
        };
      }) as never,
    });

    const chunkPromise = fetch(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "aero",
          day: "2026-12-28",
          runId: "cf-aero-sigterm-legacy",
        }),
      }),
    );

    await entered;
    const onSigterm = sigtermHandler as
      | ((timeoutMs?: number, legacyTimeoutMs?: number) => Promise<void>)
      | null;
    if (!onSigterm) throw new Error("expected sigterm handler");
    await onSigterm(5_000, 5_000);
    expect(exitCodes).toEqual([]);

    releaseChunk();
    const res = await chunkPromise;
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      vehicles: Array<{ vin: string }>;
    };
    expect(body.status).toBe("complete");
    expect(body.vehicles).toHaveLength(1);
    expect(exitCodes).toEqual([]);
  }

  // 2. Active autonomous run + pendingBatches: SIGTERM waits until pendingBatches drains, then awaits stopServer before exit(0).
  {
    let sigtermHandler:
      | ((timeoutMs?: number, legacyTimeoutMs?: number) => Promise<void>)
      | null = null;
    const events: string[] = [];
    const fetch = createIngestionContainerHandler({
      secret: "test-secret",
      maxVehiclesPerResponse: 1,
      registerSigterm: (h) => {
        sigtermHandler = h;
      },
      stopServer: async () => {
        events.push("stopServer");
      },
      exit: (code) => {
        events.push(`exit:${code}`);
      },
      fetcher: (async (cursor: Record<string, unknown>) => ({
        status: "complete",
        cursor,
        pagesProcessed: 1,
        vehiclesProcessed: 2,
        uniqueVehicles: 2,
        rejectedVehicles: 0,
        duplicateVehicles: 0,
        vehicles: [
          {
            source: "aero",
            vin: "1HGCM82633A000001",
            locationCode: "aero-main",
            year: 2010,
            make: "Honda",
            model: "Accord",
            raw: {},
          },
          {
            source: "aero",
            vin: "1HGCM82633A000002",
            locationCode: "aero-main",
            year: 2011,
            make: "Honda",
            model: "Civic",
            raw: {},
          },
        ],
        yards: [{ source: "aero", code: "aero-main", name: "Aero" }],
        observedVins: ["1HGCM82633A000001", "1HGCM82633A000002"],
        errors: [],
      })) as never,
    });

    // Trigger a legacy request that leaves 1 slice in pendingBatches.
    const r1 = await fetch(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "aero",
          day: "2026-12-28",
          runId: "cf-aero-pending-batch",
        }),
      }),
    );
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      batchContinuation?: { id: string; offset: number };
    };
    expect(b1.batchContinuation).toBeDefined();

    // Mark an autonomous run as started (will quickly fail connecting to unreachable worker, leaving autonomousEverStarted = true).
    const startRes = await fetch(
      new Request("http://container/run/start", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runnerKey: "byot",
          source: "byot",
          day: "2026-12-28",
          runId: "auto-byot-sigterm-1",
          leaseToken: "tok",
          workerUrl: "http://127.0.0.1:1",
        }),
      }),
    );
    expect(startRes.status).toBe(202);

    const onSigterm = sigtermHandler as
      | ((timeoutMs?: number, legacyTimeoutMs?: number) => Promise<void>)
      | null;
    if (!onSigterm) throw new Error("expected sigterm handler");

    const sigtermPromise = onSigterm(50, 5_000);
    await new Promise((r) => setTimeout(r, 80));
    // Must NOT exit while pendingBatches still holds an undrained slice!
    expect(events).toEqual([]);

    // Drain the final slice -> SIGTERM now calls stopServer and then exit(0).
    const r2 = await fetch(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "aero",
          day: "2026-12-28",
          runId: "cf-aero-pending-batch",
          batchContinuation: b1.batchContinuation,
        }),
      }),
    );
    expect(r2.status).toBe(200);
    await sigtermPromise;
    expect(events).toEqual(["stopServer", "exit:0"]);
  }
});

test("real spawned Bun.serve process delivers a multi-MB legacy /crawl/chunk JSON response across real SIGTERM", async () => {
  const script = `
    import { startIngestionContainerServer } from ${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)};
    const padding = "x".repeat(1_200);
    const vehicles = Array.from({ length: 3_800 }, (_, i) => ({
      source: "row52",
      vin: "1HGCM82633A" + String(i).padStart(6, "0"),
      locationCode: "row52-main",
      year: 2015,
      make: "Honda",
      model: "Accord",
      raw: { pad: padding },
    }));
    const server = startIngestionContainerServer({
      hostname: "127.0.0.1",
      port: 0,
      idleMs: 60_000,
      secret: "spawn-secret",
      maxVehiclesPerResponse: 10_000,
      fetcher: (async (cursor) => {
        console.log("CHUNK_ENTERED");
        await new Promise((r) => setTimeout(r, 250));
        return {
          status: "complete",
          cursor: { ...cursor, done: true },
          pagesProcessed: 1,
          vehiclesProcessed: vehicles.length,
          uniqueVehicles: vehicles.length,
          rejectedVehicles: 0,
          duplicateVehicles: 0,
          vehicles,
          yards: [{ source: "row52", code: "row52-main", name: "Row52" }],
          observedVins: vehicles.map((v) => v.vin),
          errors: [],
        };
      }),
    });
    console.log("PORT=" + server.port);
  `;

  const proc = Bun.spawn(["bun", "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const waitForLine = async (prefix: string): Promise<string> => {
      while (true) {
        const idx = buf.indexOf("\n");
        if (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith(prefix)) return line;
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`Process stdout ended before ${prefix}`);
        buf += decoder.decode(chunk.value, { stream: true });
      }
    };

    const portLine = await waitForLine("PORT=");
    const port = Number(portLine.slice("PORT=".length));
    expect(port).toBeGreaterThan(0);

    const reqPromise = fetch(`http://127.0.0.1:${port}/crawl/chunk`, {
      method: "POST",
      headers: {
        authorization: "Bearer spawn-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "row52",
        day: "2026-12-28",
        runId: "cf-row52-spawn-sigterm",
      }),
    });

    await waitForLine("CHUNK_ENTERED");
    // Send a real OS SIGTERM while the legacy chunk is in flight!
    proc.kill("SIGTERM");

    const res = await reqPromise;
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(Buffer.byteLength(text)).toBeGreaterThan(4_500_000);
    const parsed = JSON.parse(text) as {
      status: string;
      terminal: boolean;
      vehicles: unknown[];
    };
    expect(parsed.status).toBe("complete");
    expect(parsed.terminal).toBe(true);
    expect(parsed.vehicles).toHaveLength(3_800);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}, 20_000);

test("unknown urgiisTenantCode is rejected with HTTP 400 on /run/start and /crawl/chunk instead of crawling all 19 tenants", async () => {
  let fetcherCalled = false;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async () => {
      fetcherCalled = true;
      throw new Error("should not reach fetcher");
    }) as never,
  });

  const startRes = await handler(
    new Request("http://container/run/start", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runnerKey: "urgiis:bogus",
        source: "urgiis",
        urgiisTenantCode: "bogus",
        day: "2026-12-28",
        runId: "auto-urgiis-bogus",
        leaseToken: "tok",
        workerUrl: "http://worker.internal",
      }),
    }),
  );
  expect(startRes.status).toBe(400);

  const chunkRes = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "urgiis",
        urgiisTenantCode: "bogus",
        day: "2026-12-28",
        runId: "cf-urgiis-bogus",
      }),
    }),
  );
  expect(chunkRes.status).toBe(400);
  expect(fetcherCalled).toBe(false);
});

test("POST /crawl/chunk with smoke: true validates auth, source, cursor, and disallowedSources without invoking fetcher or recording", async () => {
  let fetcherCalled = false;
  let recordingCalled = false;

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    disallowedSources: new Set(["gopullit"]),
    fetcher: (async () => {
      fetcherCalled = true;
      throw new Error("fetcher must not be invoked during smoke chunk");
    }) as never,
    recordingSink: {
      upload: async () => {
        recordingCalled = true;
      },
    },
  });

  const unauthRes = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "speedys",
        day: "2026-12-28",
        runId: "smoke-http-1",
        smoke: true,
      }),
    }),
  );
  expect(unauthRes.status).toBe(401);

  const disallowedRes = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "gopullit",
        day: "2026-12-28",
        runId: "smoke-http-disallowed",
        smoke: true,
      }),
    }),
  );
  expect(disallowedRes.status).toBe(400);

  const invalidSmokeFlagRes = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "speedys",
        day: "2026-12-28",
        runId: "smoke-invalid-flag",
        smoke: "yes",
      }),
    }),
  );
  expect(invalidSmokeFlagRes.status).toBe(400);

  const okRes = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "speedys",
        day: "2026-12-28",
        runId: "smoke-http-ok",
        smoke: true,
        recording: { enabled: true, chunkSeq: 1 },
      }),
    }),
  );
  expect(okRes.status).toBe(200);
  const body = (await okRes.json()) as {
    source: string;
    status: string;
    terminal: boolean;
    pagesProcessed: number;
    vehicles: unknown[];
    yards: unknown[];
    observedVins: unknown[];
    errors: string[];
  };
  expect(body.source).toBe("speedys");
  expect(body.status).toBe("paused");
  expect(body.terminal).toBe(false);
  expect(body.pagesProcessed).toBe(0);
  expect(body.vehicles).toEqual([]);
  expect(body.yards).toEqual([]);
  expect(body.observedVins).toEqual([]);
  expect(body.errors).toEqual([]);
  expect(fetcherCalled).toBe(false);
  expect(recordingCalled).toBe(false);
});

test("POST /engine/chunk enforces bearer auth and slices a 10,000-vehicle Complete response across batchContinuation with every RPC response under 3 MiB", async () => {
  const totalVehicles = 10_000;
  const maxRpcBytes = 3 * 1024 * 1024;
  let executorCalls = 0;

  const syntheticVehicles = Array.from({ length: totalVehicles }, (_, i) => ({
    source: "row52",
    vin: `1FAHP2J89${String(i + 1).padStart(8, "0")}`,
    year: 2010 + (i % 12),
    make: "Ford",
    model: "Focus",
    color: "Blue",
    stockNumber: `STK-${i + 1}`,
    imageUrl: `https://cdn.row52.test/v/${i + 1}.jpg`,
    availableDate: "2026-12-29",
    locationCode: "row52-alpha",
    locationName: "Row52 Alpha",
    locationCity: "Oakland",
    state: "California",
    stateAbbr: "CA",
    lat: 37.8,
    lng: -122.2,
    section: null,
    row: String((i % 40) + 1),
    space: null,
    detailsUrl: `https://row52.test/vehicle/${i + 1}`,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  }));

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    executeEngineChunk: async () => {
      executorCalls += 1;
      return {
        ok: true,
        response: {
          source: "row52",
          status: "complete",
          terminal: true,
          cursor: {
            __unifiedEngine: 1,
            envelope: {
              version: 1,
              cursorKey: "engine-progress/v1/2026-12-30/row52/r-10k/cursor.json.gz",
              sha256: "a".repeat(64),
              compressedBytes: 512,
              source: "row52",
              day: "2026-12-30",
              runId: "r-10k",
              counts: {
                raw: totalVehicles,
                accepted: totalVehicles,
                rejected: 0,
                duplicates: 0,
                pagesDone: 10,
                totalBytes: 1_000_000,
              },
            },
          },
          pagesProcessed: 10,
          raw: totalVehicles,
          processed: totalVehicles,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: syntheticVehicles,
          yards: [
            {
              source: "row52",
              code: "row52-alpha",
              name: "Row52 Alpha",
              operator: "Row52",
              address: "100 Main St",
              city: "Oakland",
              state: "CA",
              postalCode: "94601",
              lat: 37.8,
              lng: -122.2,
              websiteUrl: "https://row52.test/alpha",
              phone: null,
              email: null,
            },
          ],
          observedVins: syntheticVehicles.map((v) => ({
            vin: v.vin,
            locationCode: v.locationCode,
          })),
          errors: [],
        },
      };
    },
  });

  // Unauthenticated request rejected with 401.
  const unauth = await handler(
    new Request("http://container/engine/chunk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "row52",
        day: "2026-12-30",
        runId: "r-10k",
      }),
    }),
  );
  expect(unauth.status).toBe(401);

  // Drain all slices via batchContinuation (4,000 + 4,000 + 2,000 = 10,000).
  const collectedVins: string[] = [];
  const sliceSizes: number[] = [];
  const responseByteSizes: number[] = [];
  let continuation: { id: string; offset: number } | undefined;
  let finalBody: Record<string, unknown> | null = null;

  for (let step = 0; step < 10; step += 1) {
    const res = await handler(
      new Request("http://container/engine/chunk", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "row52",
          day: "2026-12-30",
          runId: "r-10k",
          priorSnapshotKey:
            "engine-parts/2026-12-30/row52/r-10k/prior-snapshot.json.gz",
          ...(continuation !== undefined ? { batchContinuation: continuation } : {}),
        }),
      }),
    );

    expect(res.status).toBe(200);
    const rawText = await res.text();
    const byteSize = Buffer.byteLength(rawText, "utf8");
    responseByteSizes.push(byteSize);
    expect(byteSize).toBeLessThan(maxRpcBytes);

    const parsed = JSON.parse(rawText) as {
      status: string;
      terminal: boolean;
      cursor: unknown;
      vehicles: Array<{ vin: string }>;
      yards: unknown[];
      observedVins: unknown[];
      batchContinuation?: { id: string; offset: number };
    };

    sliceSizes.push(parsed.vehicles.length);
    for (const v of parsed.vehicles) collectedVins.push(v.vin);

    if (parsed.batchContinuation !== undefined) {
      expect(parsed.status).toBe("paused");
      expect(parsed.terminal).toBe(false);
      expect(parsed.cursor).toBeNull();
      expect(parsed.yards).toEqual([]);
      expect(parsed.observedVins).toEqual([]);
      continuation = parsed.batchContinuation;
    } else {
      finalBody = parsed;
      break;
    }
  }

  expect(executorCalls).toBe(1);
  expect(sliceSizes).toEqual([4_000, 4_000, 2_000]);
  expect(collectedVins).toHaveLength(totalVehicles);
  expect(new Set(collectedVins).size).toBe(totalVehicles);
  expect(responseByteSizes.every((b) => b < maxRpcBytes)).toBe(true);
  expect(finalBody).not.toBeNull();
  if (finalBody === null) throw new Error("Expected final chunk response.");
  expect(finalBody.status).toBe("complete");
  expect(finalBody.terminal).toBe(true);
  expect(
    Array.isArray(finalBody.observedVins) ? finalBody.observedVins.length : -1,
  ).toBe(totalVehicles);

  // Re-submitting an already-consumed continuation fails closed with 503.
  const stale = await handler(
    new Request("http://container/engine/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "row52",
        day: "2026-12-30",
        runId: "r-10k",
        batchContinuation: continuation,
      }),
    }),
  );
  expect(stale.status).toBe(503);
});

test("POST /crawl/chunk with engineMode='unified' dispatches through the container engine handler and batchContinuation", async () => {
  let calledWith: unknown = null;
  let legacyFetcherCalled = false;

  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    maxVehiclesPerResponse: 2,
    fetcher: (async () => {
      legacyFetcherCalled = true;
      throw new Error("Legacy fetcher must not run for engineMode='unified'.");
    }) as never,
    executeEngineChunk: async (payload) => {
      calledWith = payload;
      return {
        ok: true,
        response: {
          source: "pyp",
          status: "complete",
          terminal: true,
          cursor: null,
          pagesProcessed: 1,
          raw: 3,
          processed: 3,
          rejected: 0,
          duplicateVehicles: 0,
          vehicles: [
            { vin: "1FAHP2J8900000001", locationCode: "pyp-1" },
            { vin: "1FAHP2J8900000002", locationCode: "pyp-1" },
            { vin: "1FAHP2J8900000003", locationCode: "pyp-1" },
          ],
          yards: [{ code: "pyp-1" }],
          observedVins: [
            { vin: "1FAHP2J8900000001", locationCode: "pyp-1" },
            { vin: "1FAHP2J8900000002", locationCode: "pyp-1" },
            { vin: "1FAHP2J8900000003", locationCode: "pyp-1" },
          ],
          errors: [],
        },
      };
    },
  });

  const first = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        engineMode: "unified",
        source: "pyp",
        day: "2026-12-30",
        runId: "r-pyp-1",
        priorSnapshotKey:
          "engine-parts/2026-12-30/pyp/r-pyp-1/prior-snapshot.json.gz",
      }),
    }),
  );
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as {
    status: string;
    vehicles: unknown[];
    batchContinuation?: { id: string; offset: number };
  };
  expect(firstBody.status).toBe("paused");
  expect(firstBody.vehicles).toHaveLength(2);
  expect(firstBody.batchContinuation?.offset).toBe(2);
  expect(legacyFetcherCalled).toBe(false);
  expect(calledWith).not.toBeNull();

  const second = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        engineMode: "unified",
        source: "pyp",
        day: "2026-12-30",
        runId: "r-pyp-1",
        batchContinuation: firstBody.batchContinuation,
      }),
    }),
  );
  expect(second.status).toBe(200);
  const secondBody = (await second.json()) as {
    status: string;
    terminal: boolean;
    vehicles: unknown[];
  };
  expect(secondBody.status).toBe("complete");
  expect(secondBody.terminal).toBe(true);
  expect(secondBody.vehicles).toHaveLength(1);
});
