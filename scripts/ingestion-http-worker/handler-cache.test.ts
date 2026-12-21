import { expect, test } from "bun:test";
import {
  createWorkerHandlerCache,
  WORKER_MAX_VEHICLES_PER_RESPONSE,
} from "./handler-cache";
import { createIngestionContainerHandler } from "../ingestion-container/server";

test("createWorkerHandlerCache reuses one handler per secret so batchContinuation pendingBatches survives", async () => {
  let buildCount = 0;
  let seenMaxVehicles: number | undefined;

  const getHandler = createWorkerHandlerCache((options) => {
    buildCount += 1;
    seenMaxVehicles = options?.maxVehiclesPerResponse;
    return createIngestionContainerHandler({
      ...options,
      maxVehiclesPerResponse: 2,
      fetcher: (async (cursor: Record<string, unknown>) => ({
        cursor: { ...cursor, phase: "complete" },
        status: "complete",
        pagesProcessed: 1,
        vehiclesProcessed: 3,
        uniqueVehicles: 3,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [
          { vin: "1HGCM82633A004352", locationCode: "yard-1" },
          { vin: "1HGCM82633A004353", locationCode: "yard-1" },
          { vin: "1HGCM82633A004354", locationCode: "yard-1" },
        ],
        yards: [],
        observedVins: [],
      })) as never,
    });
  });

  const env = { INGESTION_CONTAINER_SECRET: "secret-a" };
  const h1 = getHandler(env);
  const h2 = getHandler(env);
  expect(h1).toBe(h2);
  expect(buildCount).toBe(1);
  expect(seenMaxVehicles).toBe(WORKER_MAX_VEHICLES_PER_RESPONSE);

  const first = await h1(
    new Request("http://ingestion-http-runner/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-a",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "weberbrothers",
        day: "2026-12-21",
        runId: "wb-1",
      }),
    }),
  );
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as {
    batchContinuation?: { id: string; offset: number };
    vehicles: unknown[];
  };
  expect(firstBody.vehicles).toHaveLength(2);
  expect(firstBody.batchContinuation).toBeDefined();

  const second = await h2(
    new Request("http://ingestion-http-runner/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-a",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "weberbrothers",
        day: "2026-12-21",
        runId: "wb-1",
        batchContinuation: firstBody.batchContinuation,
      }),
    }),
  );
  expect(second.status).toBe(200);
  const secondBody = (await second.json()) as {
    batchContinuation?: unknown;
    vehicles: unknown[];
    terminal: boolean;
  };
  expect(secondBody.vehicles).toHaveLength(1);
  expect(secondBody.batchContinuation).toBeUndefined();
  expect(secondBody.terminal).toBe(true);

  const rotated = getHandler({ INGESTION_CONTAINER_SECRET: "secret-b" });
  expect(rotated).not.toBe(h1);
  expect(buildCount).toBe(2);
});
