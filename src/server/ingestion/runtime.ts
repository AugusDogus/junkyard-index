import { Effect, Layer, ManagedRuntime } from "effect";
import { env } from "~/env";
import { BoatReaderConfig } from "./boat-reader";
import { Config, Database } from "./context";
import { PausedChunkWait } from "./paused-chunk-wait";

type LegacyDb = typeof import("~/lib/db").db;

let cachedLegacyDbPromise: Promise<LegacyDb | null> | null = null;

/** Lazily loads the legacy Turso client only when TURSO_DATABASE_URL is set.
 * Cloudflare ingestion runners leave TURSO_* unset and receive live Postgres
 * and R2 state through the Worker chunk protocol. */
export function loadOptionalLegacyDb(): Promise<LegacyDb | null> {
  if (!process.env.TURSO_DATABASE_URL?.trim()) {
    return Promise.resolve(null);
  }
  cachedLegacyDbPromise ??= import("~/lib/db").then((mod) => mod.db);
  return cachedLegacyDbPromise;
}

const DatabaseLive = Layer.effect(
  Database,
  Effect.promise(() => loadOptionalLegacyDb()),
);
const ConfigLive = Layer.succeed(Config, {
  betterStackHeartbeatUrl: env.BETTERSTACK_HEARTBEAT_URL,
  hyperbrowserApiKey: env.HYPERBROWSER_API_KEY,
  kernelApiKey: env.KERNEL_API_KEY,
  tinyfishApiKey: env.TINYFISH_API_KEY,
  // A blank secret stays "", which reads as unset everywhere except where a
  // connector must not fall back to direct requests.
  ingestionProxyUrl: env.INGESTION_PROXY_URL?.trim(),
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
