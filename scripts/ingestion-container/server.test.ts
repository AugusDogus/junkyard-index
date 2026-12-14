import { expect, test } from "bun:test";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";
import { IngestionSnapshotStore } from "../../src/server/ingestion/ingestion-snapshot-store";
import { createIngestionContainerHandler } from "./server";

test("health endpoint advertises all 94 production ingestion sources", async () => {
  const handler = createIngestionContainerHandler({ secret: "test-secret" });
  const res = await handler(new Request("http://container/health"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ready: true, sources: 94 });
  expect(INGESTION_SOURCES.length).toBe(94);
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
  const body = (await ok.json()) as { source: string; status: string; terminal: boolean };
  expect(body.source).toBe("row52");
  expect(body.status).toBe("complete");
  expect(body.terminal).toBe(true);
});

test("the shared container dispatches army and partsgalore through the universal handoff", async () => {
  let calls = 0;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      calls++;
      throw new Error("Unexpected dispatch");
    },
  });
  for (const source of ["army", "partsgalore"]) {
    const response = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify({ source, day: "2026-12-12", runId: "universal" }),
      }),
    );
    expect(response.status).toBe(500);
  }
  expect(calls).toBe(2);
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
      checkpointState: { session: {}, pages: { yardA: { "0": { total: 250 } } } },
    })) as never,
  });

  const response = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: { authorization: "Bearer test-secret" },
      body: JSON.stringify({ source: "autorecycler", day: "2026-12-13", runId: "ar-1" }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    cursor: { statePath: string | null };
    checkpointState?: unknown;
  };
  expect(typeof body.cursor.statePath).toBe("string");
  expect(body.cursor.statePath).not.toBeNull();
  expect(body.checkpointState).toBeUndefined();
  const loaded = await store.load(body.cursor.statePath!);
  expect(loaded.checkpointState).toEqual({ session: {}, pages: { yardA: { "0": { total: 250 } } } });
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
      body: JSON.stringify({ source: "whitebradstreet", day: "2026-12-14", runId: "wb-1" }),
    }),
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as { retryAfterMs?: number };
  expect(body.retryAfterMs).toBeGreaterThan(60_000);
  expect(body.retryAfterMs).toBeLessThanOrEqual(120_000);
});
