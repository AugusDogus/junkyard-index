import { Effect } from "effect";
import { ingestionValidation } from "./ingestion-validation";
import type { ProviderChunkDeferral } from "./provider-chunk-clock";
import { WeberbrothersProviderError } from "./weberbrothers-client";
import {
  WeberbrothersRecordSchema,
  type WeberbrothersPost,
  type WeberbrothersRecord,
} from "./weberbrothers-parser";

export const WEBERBROTHERS_DETAIL_CACHE_PREFIX = "weberbrothers:detail:v1:";
export const WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS = 90 * 24 * 60 * 60;

const CACHE_READ_BATCH_SIZE = 200;
const CACHE_READ_CONCURRENCY = 4;

export interface WeberbrothersDetailCacheEntry {
  readonly expiresAt: number;
  readonly record: WeberbrothersRecord;
}

export interface WeberbrothersDetailCache {
  read: (
    postIds: readonly string[],
  ) => Effect.Effect<
    unknown[],
    WeberbrothersProviderError | ProviderChunkDeferral
  >;
  write: (
    records: Readonly<Record<string, WeberbrothersRecord>>,
  ) => Effect.Effect<void, WeberbrothersProviderError | ProviderChunkDeferral>;
}

/** In-memory Weber Brothers detail cache backed by an R2 snapshot passed via
 * `sourceContext` and merged back to R2 via `recordedWrites()` after each chunk.
 * Enforces the same 90-day TTL semantics as the retired Upstash Redis cache. */
export function createWeberbrothersMemoryDetailCache(
  initialEntries: Readonly<Record<string, WeberbrothersDetailCacheEntry>> = {},
  options?: {
    readonly now?: () => number;
    readonly ttlSeconds?: number;
  },
): WeberbrothersDetailCache & {
  recordedWrites(): Record<string, WeberbrothersDetailCacheEntry>;
} {
  const now = options?.now ?? (() => Date.now());
  const ttlMs =
    (options?.ttlSeconds ?? WEBERBROTHERS_DETAIL_CACHE_TTL_SECONDS) * 1_000;
  const store = new Map<string, WeberbrothersDetailCacheEntry>(
    Object.entries(initialEntries),
  );
  const writes = new Map<string, WeberbrothersDetailCacheEntry>();

  return {
    read: (postIds) =>
      Effect.sync(() => {
        const currentMs = now();
        return postIds.map((postId) => {
          const entry = store.get(postId);
          if (!entry || entry.expiresAt <= currentMs) return null;
          return entry.record;
        });
      }),
    write: (records) =>
      Effect.sync(() => {
        const expiresAt = now() + ttlMs;
        for (const [postId, record] of Object.entries(records)) {
          const entry: WeberbrothersDetailCacheEntry = { expiresAt, record };
          store.set(postId, entry);
          writes.set(postId, entry);
        }
      }),
    recordedWrites: () => Object.fromEntries(writes),
  };
}

/** Validate a cached detail record against the live listing post. Any schema
 * mismatch or changed URL, title, stock or post ID is treated as a cache miss
 * so the connector re-fetches the live detail page. */
export function matchCachedWeberbrothersRecord(
  raw: unknown,
  post: WeberbrothersPost,
): WeberbrothersRecord | null {
  if (raw === null || raw === undefined) return null;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = WeberbrothersRecordSchema.safeParse(value);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (
    record.post.nativePostId !== post.nativePostId ||
    record.post.url !== post.url ||
    record.post.title !== post.title ||
    record.post.stock !== post.stock ||
    record.heading !== post.title ||
    (post.stock && record.stock !== post.stock)
  ) {
    return null;
  }
  return record;
}

export function loadCachedWeberbrothersDetails(
  posts: readonly WeberbrothersPost[],
  cache: WeberbrothersDetailCache,
): Effect.Effect<
  Record<string, WeberbrothersRecord>,
  WeberbrothersProviderError | ProviderChunkDeferral
> {
  return Effect.gen(function* () {
    if (!posts.length) return {};
    const batches: WeberbrothersPost[][] = [];
    for (let offset = 0; offset < posts.length; offset += CACHE_READ_BATCH_SIZE) {
      batches.push(posts.slice(offset, offset + CACHE_READ_BATCH_SIZE));
    }
    const result: Record<string, WeberbrothersRecord> = {};
    yield* Effect.forEach(
      batches,
      (batch) =>
        Effect.gen(function* () {
          const cached = yield* cache.read(
            batch.map((post) => post.nativePostId),
          );
          yield* ingestionValidation({
            try: () => {
              if (cached.length !== batch.length) {
                throw new Error("Weber detail cache response length changed");
              }
              for (const [index, post] of batch.entries()) {
                const matched = matchCachedWeberbrothersRecord(
                  cached[index],
                  post,
                );
                if (matched) result[post.nativePostId] = matched;
              }
            },
            catch: (cause) =>
              new WeberbrothersProviderError({
                operation: "validate persistent detail cache",
                cause,
              }),
          });
        }),
      { concurrency: CACHE_READ_CONCURRENCY },
    );
    return result;
  });
}
