import { Effect, Layer, ManagedRuntime } from "effect";
import { db } from "~/lib/db";
import { env } from "~/env";
import { BoatReaderConfig } from "./boat-reader";
import { Config, Database } from "./context";
import { IngestionProxy } from "./ingestion-proxy";
import { PausedChunkWait } from "./paused-chunk-wait";

export { Config, Database } from "./context";

const DatabaseLive = Layer.succeed(Database, db);
const ConfigLive = Layer.succeed(Config, {
  betterStackHeartbeatUrl: env.BETTERSTACK_HEARTBEAT_URL,
  hyperbrowserApiKey: env.HYPERBROWSER_API_KEY,
  kernelApiKey: env.KERNEL_API_KEY,
  ingestionProxyUrl: IngestionProxy.fromEnv(env),
  boatReader: BoatReaderConfig.fromEnv(env),
});

export const IngestionLayer = Layer.mergeAll(DatabaseLive, ConfigLive);

const runtime = ManagedRuntime.make(IngestionLayer);

/**
 * Run an ingestion Effect program to a Promise.
 * Used at the boundary between workflow steps and Effect internals. Inside a
 * durable source chunk it records the refusals the chunk returns a checkpoint
 * for (`PausedChunkWait`).
 */
export const runIngestionEffect = <A, E>(
  effect: Effect.Effect<A, E, Layer.Layer.Success<typeof IngestionLayer>>,
): Promise<A> => runtime.runPromise(PausedChunkWait.bind(effect));
