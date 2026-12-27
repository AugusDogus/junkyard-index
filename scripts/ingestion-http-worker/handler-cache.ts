import type { RecordingsR2Bucket } from "../../src/server/ingestion/page-recorder";
import { createIngestionContainerHandler } from "../ingestion-container/server";
import { CONTAINER_ONLY_SOURCES } from "./container-only-sources";

export type WorkerEnvBindings = Record<string, unknown> & {
  readonly INGESTION_CONTAINER_SECRET?: string;
  readonly RECORDINGS_BUCKET?: RecordingsR2Bucket;
};
export type ChunkHandler = ReturnType<typeof createIngestionContainerHandler>;

// JSRPC returns a single JSON string directly without DO TCP framing overhead.
// Raising the slice threshold keeps large pure-HTTP chunks (e.g. weberbrothers)
// in one response, and caching the handler preserves pendingBatches across any
// remaining batchContinuation slices inside the same warm isolate.
export const WORKER_MAX_VEHICLES_PER_RESPONSE = 25_000;

export function syncProcessEnv(env: WorkerEnvBindings): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      process.env[key] = value;
    }
  }
}

export function createWorkerHandlerCache(
  factory: typeof createIngestionContainerHandler = createIngestionContainerHandler,
) {
  let cachedSecret: string | undefined;
  let cachedHandler: ChunkHandler | undefined;

  return function getOrCreateWorkerHandler(
    env: WorkerEnvBindings,
  ): ChunkHandler {
    syncProcessEnv(env);
    const secret =
      env.INGESTION_CONTAINER_SECRET ?? process.env.INGESTION_CONTAINER_SECRET;
    if (cachedHandler === undefined || cachedSecret !== secret) {
      cachedSecret = secret;
      cachedHandler = factory({
        secret,
        disallowedSources: CONTAINER_ONLY_SOURCES,
        maxVehiclesPerResponse: WORKER_MAX_VEHICLES_PER_RESPONSE,
      });
    }
    return cachedHandler;
  };
}
