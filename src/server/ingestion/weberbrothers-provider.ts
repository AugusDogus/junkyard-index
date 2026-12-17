import { Redis } from "@upstash/redis";
import { Effect } from "effect";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import {
  streamWeberbrothersInventory,
  type WeberbrothersOptions,
} from "./weberbrothers-connector";
import {
  WEBERBROTHERS_DETAIL_CACHE_PREFIX,
  WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS,
  type WeberbrothersDetailCache,
} from "./weberbrothers-detail-cache";

function detailCacheError(operation: string, cause: unknown) {
  return new ProviderNotReadyDeferred({
    provider: "Weber Brothers",
    detail: `${operation} failed (${cause instanceof Error ? cause.message : String(cause)}).`,
  });
}

export function createWeberbrothersRedisDetailCache(
  url: string,
  token: string,
): WeberbrothersDetailCache {
  const redis = new Redis({ url, token });
  return {
    read: (postIds) =>
      Effect.tryPromise({
        try: () =>
          redis.mget<unknown[]>(
            ...postIds.map((id) => WEBERBROTHERS_DETAIL_CACHE_PREFIX + id),
          ),
        catch: (cause) =>
          detailCacheError("load persistent detail cache", cause),
      }),
    write: (records) =>
      Effect.tryPromise({
        try: async () => {
          const entries = Object.entries(records);
          if (!entries.length) return;
          const pipeline = redis.pipeline();
          for (const [postId, record] of entries) {
            pipeline.set(WEBERBROTHERS_DETAIL_CACHE_PREFIX + postId, record, {
              ex: WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS,
            });
          }
          await pipeline.exec();
        },
        catch: (cause) =>
          detailCacheError("save persistent detail cache", cause),
      }),
  };
}

/** Step-only transport wiring. Never import into workflow-side cursor modules. */
export function streamWeberbrothersInventoryFromProvider<E, R>(
  options: Omit<WeberbrothersOptions<E, R>, "detailCache">,
) {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const detailCache =
    url && token ? createWeberbrothersRedisDetailCache(url, token) : undefined;
  return streamWeberbrothersInventory({
    ...options,
    detailCache,
  });
}
