import { afterEach, beforeEach, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { connectorChunkMetrics } from "./connector-chunk";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import { RECONCILIATION_TEST_SCHEMA } from "./durable-reconciliation-test-fixtures";
import { reconcileDurableIngestionRun } from "./durable-reconciliation";
import { validateDurableSourceRuns } from "./durable-source-validation";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import type { CanonicalVehicle } from "./types";
import { YardCheckPolicy } from "./yard-check-policy";
import type { Yard } from "~/lib/yard";
import { createHash, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { streamPartsGaloreInventory } from "./partsgalore-connector";

const keys = [
  "PARTSGALORE_CRAWL_OWNER",
  "CRAWL_BUDGET_ORIGIN",
  "CRAWL_BUDGET_VERCEL_KEY",
];
const previous = keys.map((key) => [key, process.env[key]] as const);
const originalFetch = globalThis.fetch;
const run = { day: "2026-12-02", runId: randomUUID() };
const body = await Bun.file(
  new URL("./fixtures/partsgalore-catalog.html", import.meta.url),
).text();

beforeEach(() => {
  process.env.PARTSGALORE_CRAWL_OWNER = "cloudflare";
  process.env.CRAWL_BUDGET_ORIGIN =
    "https://junkyard-index-rewrite-crawlbudget-test.augusdogus.workers.dev";
  process.env.CRAWL_BUDGET_VERCEL_KEY = "a".repeat(64);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("ordinary connector parses sealed bytes and never calls the supplier in shared mode", async () => {
  let reads = 0;
  let status = 200;
  let hash = createHash("sha256").update(body).digest("hex");
  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL, request?: RequestInit) => {
      expect(url).toBe(
        "https://junkyard-index-rewrite-crawlbudget-test.augusdogus.workers.dev/v1/vercel/partsgalore/ordinary",
      );
      expect(request?.method).toBe("POST");
      expect(request?.body).toBe(JSON.stringify(run));
      reads++;

      return new Response(body, {
        status,
        headers: {
          "content-type": "application/octet-stream",
          "x-origin-status": "200",
          "x-partsgalore-attempt": randomUUID(),
          "x-partsgalore-sha256": hash,
        },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const count: number[] = [];
  const ingest = (sharedRun?: typeof run, startCursor: 0 | 1 = 0) =>
    Effect.runPromise(
      streamPartsGaloreInventory({
        sharedRun,
        startCursor,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            count.push(vehicles.length);
          }),
      }),
    );

  expect(await ingest(run)).toMatchObject({
    status: "complete",
    count: 2,
    cursor: 1,
  });
  await ingest(run, 1);
  await expect(ingest()).rejects.toThrow("shared acquisition requires");
  expect(reads).toBe(1);
  status = 429;
  await expect(ingest(run)).rejects.toThrow("HTTP 429");
  status = 200;
  hash = "0".repeat(64);
  await expect(ingest(run)).rejects.toThrow("sealed hash");
  expect(count).toEqual([2]);
  expect(reads).toBe(3);
});

test("the ordinary publisher independently accepts the shared Detroit census", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const newVins = Array.from(
    { length: 1048 },
    (_, i) => "2C4RC1CG6ER" + String(i).padStart(6, "0"),
  );
  const vins = ["3N69R9M338069", "2C4RC1CG6ER328677", ...newVins].sort();
  const html = body.replace(
    "</tbody>",
    newVins
      .map(
        (vin) =>
          `<tr><td>2014</td><td>Chrysler</td><td>Town &amp; Country</td><td>${vin}</td><td></td><td>${day}</td><td>39</td></tr>`,
      )
      .join("") + "</tbody>",
  );
  const hash = createHash("sha256").update(html).digest("hex");
  let reads = 0;

  globalThis.fetch = Object.assign(
    async (url: RequestInfo | URL) => {
      expect(url).toBe(
        "https://junkyard-index-rewrite-crawlbudget-test.augusdogus.workers.dev/v1/vercel/partsgalore/ordinary",
      );
      reads++;
      return new Response(html, {
        headers: {
          "content-type": "application/octet-stream",
          "x-origin-status": "200",
          "x-partsgalore-attempt": randomUUID(),
          "x-partsgalore-sha256": hash,
        },
      });
    },
    { preconnect: originalFetch.preconnect },
  );

  const client = createClient({ url: ":memory:" });
  try {
    await client.executeMultiple(RECONCILIATION_TEST_SCHEMA);
    await client.executeMultiple(
      await Bun.file(
        new URL("../../../drizzle/0007_yard_metadata.sql", import.meta.url),
      ).text(),
    );
    const database = drizzle(client);
    const snapshotStore = IngestionSnapshotStore.memory();
    const repository = createDurableIngestionRepository(
      database,
      client,
      snapshotStore,
    );
    const { runId } = run;
    await repository.initialize(runId, async () => ["partsgalore"]);
    const vehicles: CanonicalVehicle[] = [];
    const yards: Yard[] = [];
    const result = await Effect.runPromise(
      streamPartsGaloreInventory({
        sharedRun: { day, runId },
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
        onYards: (batch) =>
          Effect.sync(() => {
            yards.push(...batch);
          }),
      }),
    );
    await repository.checkpointChunk({
      runId,
      requestedCursor: { source: "partsgalore", catalog: 0 },
      fetched: {
        cursor: { source: "partsgalore", catalog: result.cursor },
        status: result.status,
        pagesProcessed: result.pagesProcessed,
        ...connectorChunkMetrics(result, vehicles.length),
        errors: result.errors,
        vehicles,
        yards,
        yardChecks: YardCheckPolicy.chunkReports("partsgalore", vehicles),
        observedVins: result.observedVins ?? [],
      },
    });
    expect(
      await validateDurableSourceRuns({
        runId,
        database,
        batchClient: client,
        snapshotStore,
      }),
    ).toMatchObject({ status: "ready", acceptedSources: ["partsgalore"] });
    expect(
      await reconcileDurableIngestionRun({
        runId,
        database,
        batchClient: client,
        snapshotStore,
      }),
    ).toMatchObject({ status: "complete" });
    const membership = await client.execute(
      "SELECT vin, location_code FROM vehicle WHERE source='partsgalore'",
    );
    expect(membership.rows.map(({ vin }) => vin).sort()).toEqual(vins);
    expect(reads).toBe(1);
    const membershipSha256 = createHash("sha256")
      .update(
        JSON.stringify(
          membership.rows
            .map(({ vin, location_code }) =>
              JSON.stringify([vin, location_code]),
            )
            .sort(),
        ),
      )
      .digest("hex");
    console.log(
      JSON.stringify({
        accepted: vins.length,
        bodySha256: hash,
        membershipSha256,
      }),
    );
  } finally {
    client.close();
  }
});
