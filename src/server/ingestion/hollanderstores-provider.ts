import { Redis } from "@upstash/redis";
import { Effect } from "effect";
import { HollanderstoresProviderError } from "./hollanderstores-client";
import {
  streamHollanderstoresInventory,
  type HollanderstoresOptions,
} from "./hollanderstores-connector";
import {
  cachedHollanderstoresMakes,
  loadHollanderstoresMakes,
  type HollanderstoresMakeCache,
} from "./hollanderstores-make-cache";

const prefix = "hollanderstores:vpic-make:v1:";
const MAX_PROCESS_VIN_MAKES = 100_000;
const processVinMakes = new Map<string, string>();

function createMemoryMakeCache(
  seeded?: Readonly<Record<string, string>>,
): HollanderstoresMakeCache {
  if (seeded) {
    for (const [vin, make] of Object.entries(seeded)) {
      if (processVinMakes.size < MAX_PROCESS_VIN_MAKES || processVinMakes.has(vin)) {
        processVinMakes.set(vin, make);
      }
    }
  }
  return {
    read: (vins) =>
      Effect.sync(() =>
        vins.map((vin) => seeded?.[vin] ?? processVinMakes.get(vin) ?? null),
      ),
    write: (makes) =>
      Effect.sync(() => {
        for (const [vin, make] of Object.entries(makes)) {
          if (processVinMakes.size >= MAX_PROCESS_VIN_MAKES && !processVinMakes.has(vin)) {
            const oldest = processVinMakes.keys().next().value;
            if (oldest !== undefined) processVinMakes.delete(oldest);
          }
          processVinMakes.set(vin, make);
        }
      }),
  };
}

function createRedisMakeCache(url: string, token: string): HollanderstoresMakeCache {
  const redis = new Redis({ url, token });
  return {
    read: (vins) =>
      Effect.tryPromise({
        try: () => redis.mget<unknown[]>(...vins.map((vin) => prefix + vin)),
        catch: (cause) =>
          new HollanderstoresProviderError({
            operation: "load persistent VIN make cache",
            cause,
          }),
      }),
    write: (makes) =>
      Effect.tryPromise({
        try: async () => {
          await redis.mset(
            Object.fromEntries(
              Object.entries(makes).map(([vin, make]) => [prefix + vin, make]),
            ),
          );
        },
        catch: (cause) =>
          new HollanderstoresProviderError({
            operation: "save persistent VIN make cache",
            cause,
          }),
      }),
  };
}

/** Step-only transport wiring. Never import into workflow-side cursor modules. */
export function streamHollanderstoresInventoryFromProvider<E, R>(
  options: Omit<
    HollanderstoresOptions<E, R>,
    "decodeBatch" | "loadKnownMakes"
  > & {
    cachedMakes?: Readonly<Record<string, string>>;
  },
) {
  const { cachedMakes, ...rest } = options;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const cache: HollanderstoresMakeCache =
    cachedMakes !== undefined || !redisUrl || !redisToken
      ? createMemoryMakeCache(cachedMakes)
      : createRedisMakeCache(redisUrl, redisToken);
  return streamHollanderstoresInventory({
    ...rest,
    decodeBatch: (vins) => loadHollanderstoresMakes(vins, cache),
    loadKnownMakes: (vins) => cachedHollanderstoresMakes(vins, cache),
  });
}
