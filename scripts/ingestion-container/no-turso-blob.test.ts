import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../..");

test("durable-source-fetch, container handler, and HTTP worker boot and run chunks with TURSO_*, BLOB_READ_WRITE_TOKEN, and UPSTASH_* completely unset", () => {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.TURSO_DATABASE_URL;
  delete cleanEnv.TURSO_AUTH_TOKEN;
  delete cleanEnv.BLOB_READ_WRITE_TOKEN;
  delete cleanEnv.UPSTASH_REDIS_REST_URL;
  delete cleanEnv.UPSTASH_REDIS_REST_TOKEN;
  cleanEnv.SKIP_ENV_VALIDATION = "1";

  const script = `
    import assert from "node:assert/strict";
    import { fetchDurableSourceChunk } from "./src/server/ingestion/durable-source-fetch.ts";
    import { loadOptionalLegacyDb, runIngestionEffect } from "./src/server/ingestion/runtime.ts";
    import { loadConfiguredRow52YardExclusionIds } from "./src/server/ingestion/row52-yard-exclusion.ts";
    import { loadPullapartCachedEnrichments } from "./src/server/ingestion/pullapart-enrichment-cache.ts";
    import { KernelUsage } from "./src/server/ingestion/kernel-usage.ts";
    import {
      createIngestionContainerHandler,
      handleChunkRequest,
      R2_CHECKPOINT_STATE_PREFIX,
      unpackCheckpointState,
    } from "./scripts/ingestion-container/server.ts";
    import { createWorkerHandlerCache } from "./scripts/ingestion-http-worker/handler-cache.ts";

    assert.equal(process.env.TURSO_DATABASE_URL, undefined);
    assert.equal(process.env.TURSO_AUTH_TOKEN, undefined);
    assert.equal(process.env.BLOB_READ_WRITE_TOKEN, undefined);
    assert.equal(typeof fetchDurableSourceChunk, "function");
    assert.equal(await loadOptionalLegacyDb(), null);

    const row52Excluded = await runIngestionEffect(loadConfiguredRow52YardExclusionIds());
    assert.deepEqual([...row52Excluded], [83]);

    const pullapartCached = await runIngestionEffect(
      loadPullapartCachedEnrichments([
        {
          vin: "1HGCM82633A004352",
          locID: 1,
          ticketID: 100,
          lineID: 1,
          makeID: 1,
          modelID: 1,
          modelYear: 2010,
          dateYardOn: "2026-12-20T00:00:00",
          row: "1",
          makeName: "Honda",
          modelName: "Accord",
        },
      ]),
    );
    assert.equal(pullapartCached.size, 0);

    const cap = await KernelUsage.capReached(null, "upullrparts", new Date("2026-12-26T12:00:00Z"));
    assert.equal(cap, null);

    // Container handler boots and answers /health.
    const containerHandler = createIngestionContainerHandler({ secret: "stage2-secret" });
    const containerHealth = await containerHandler(new Request("http://container/health"));
    assert.equal(containerHealth.status, 200);
    const containerHealthBody = await containerHealth.json();
    assert.equal(containerHealthBody.ready, true);

    // HTTP Worker handler boots and answers /health without Turso or Blob env bindings.
    const getWorkerHandler = createWorkerHandlerCache();
    const workerHandler = getWorkerHandler({ INGESTION_CONTAINER_SECRET: "stage2-secret" });
    const workerHealth = await workerHandler(new Request("http://worker/health"));
    assert.equal(workerHealth.status, 200);

    // Stateful connector round-trips checkpointState via R2 handoff path with zero Blob calls.
    const directoryState = { makes: ["Honda", "Toyota"], modelsByMake: { Honda: ["Civic"] } };
    const chunk1 = await handleChunkRequest(
      { source: "upullrparts", day: "2026-12-26", runId: "cf-upullrparts-1" },
      async (cursor) => ({
        cursor: {
          source: "upullrparts",
          phase: "crawl",
          location: "1",
          today: "2026-12-26",
          end: "2026-12-26",
          statePath: null,
          storesSeen: [],
        },
        status: "paused",
        pagesProcessed: 2,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
        observedVins: [],
        checkpointState: directoryState,
      }),
    );

    assert.equal(typeof chunk1.checkpointStatePath, "string");
    assert.ok(chunk1.checkpointStatePath.startsWith(R2_CHECKPOINT_STATE_PREFIX));
    assert.equal(chunk1.cursor.statePath, chunk1.checkpointStatePath);
    assert.equal(typeof chunk1.checkpointState, "string");
    assert.ok(chunk1.checkpointState.startsWith("gzip:"));
    assert.deepEqual(unpackCheckpointState(chunk1.checkpointState), directoryState);

    let loadedOnChunk2 = null;
    await handleChunkRequest(
      {
        source: "upullrparts",
        day: "2026-12-26",
        runId: "cf-upullrparts-1",
        cursor: chunk1.cursor,
        checkpointStatePath: chunk1.checkpointStatePath,
        checkpointState: chunk1.checkpointState,
      },
      async (cursor, _r, _d, _u, _p, _t, runtimeOptions) => {
        loadedOnChunk2 = await runtimeOptions.loadCheckpointState(cursor.statePath);
        return {
          cursor: { source: "upullrparts", phase: "complete", storesSeen: [1, 3] },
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
      },
    );
    assert.deepEqual(loadedOnChunk2, directoryState);
    console.log("STAGE2_ZERO_TURSO_BLOB_OK");
  `;

  const result = spawnSync("bun", ["-e", script], {
    cwd: repoRoot,
    env: cleanEnv,
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(
      `Zero-Turso/Blob subprocess failed (status ${result.status}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  expect(result.stdout).toContain("STAGE2_ZERO_TURSO_BLOB_OK");
});
