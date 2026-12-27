import { RuntimeContext } from "alchemy";
import { Cause, Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { readSourcePublicationFacts } from "../search-visibility.ts";
import { readSiteDirectoryPages } from "../site-directory-pages.ts";
import { readSiteYards } from "../site-yards.ts";
import {
  contentSha256,
  DIRECTORY_HUB_KEY,
  DIRECTORY_MANIFEST_KEY,
  DIRECTORY_STATES_PREFIX,
  directoryStateKey,
  readDirectoryManifest,
  type DirectoryBucket,
  type DirectoryHubSnapshot,
  type DirectoryManifest,
  type DirectoryStateSnapshot,
} from "./store.ts";

export const DIRECTORY_PERIODIC_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const COLD_ISOLATE_HOURLY_WINDOW_MS = 5 * 60 * 1000;
const R2_DELETE_BATCH_SIZE = 1000;

export function shouldRunPeriodicDirectorySync(params: {
  readonly nowMs: number;
  readonly lastCheckedAt: number | null;
  readonly intervalMs?: number;
}): boolean {
  const intervalMs = params.intervalMs ?? DIRECTORY_PERIODIC_SYNC_INTERVAL_MS;

  if (params.lastCheckedAt !== null) {
    return params.nowMs - params.lastCheckedAt >= intervalMs;
  }

  return params.nowMs % intervalMs < COLD_ISOLATE_HOURLY_WINDOW_MS;
}

const readLiveDirectoryPages = (nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        const visibility = yield* readSourcePublicationFacts(nowMs);
        const excluded = [...visibility.hidden, "upullitne", "brandywine"];
        const yards = yield* readSiteYards(excluded, visibility.hiddenYards);

        return yield* readSiteDirectoryPages(visibility, yards);
      }),
    );
  });

export interface DirectorySyncResult {
  readonly generatedAt: number;
  readonly writtenKeys: readonly string[];
  readonly deletedKeys: readonly string[];
  readonly skippedCount: number;
}

export const syncDirectoryPagesToR2 = Effect.fnUntraced(function* (
  bucket: DirectoryBucket,
  nowOverride?: number,
) {
  const nowMs = nowOverride ?? (yield* Clock.currentTimeMillis);
  const { regions, chains } = yield* readLiveDirectoryPages(nowMs);
  const priorManifest = yield* readDirectoryManifest(bucket);
  const priorHashes = priorManifest?.hashes ?? {};

  const nextHashes: Record<string, string> = {};
  const writtenKeys: string[] = [];
  let skippedCount = 0;

  const hubHash = contentSha256(JSON.stringify({ pages: regions, chains }));
  nextHashes[DIRECTORY_HUB_KEY] = hubHash;

  if (priorHashes[DIRECTORY_HUB_KEY] === hubHash) {
    skippedCount += 1;
  } else {
    const hubSnapshot: DirectoryHubSnapshot = {
      version: 1,
      generatedAt: nowMs,
      contentHash: hubHash,
      pages: regions,
      chains,
    };

    yield* bucket
      .put(DIRECTORY_HUB_KEY, JSON.stringify(hubSnapshot), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { contentHash: hubHash, generatedAt: String(nowMs) },
      })
      .pipe(Effect.provide(RuntimeContext.phantom));
    writtenKeys.push(DIRECTORY_HUB_KEY);
  }

  for (const region of regions.regions) {
    const key = directoryStateKey(region.slug);
    const hash = contentSha256(JSON.stringify(region));
    nextHashes[key] = hash;

    if (priorHashes[key] === hash) {
      skippedCount += 1;
      continue;
    }

    const stateSnapshot: DirectoryStateSnapshot = {
      version: 1,
      generatedAt: nowMs,
      contentHash: hash,
      region,
    };

    yield* bucket
      .put(key, JSON.stringify(stateSnapshot), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { contentHash: hash, generatedAt: String(nowMs) },
      })
      .pipe(Effect.provide(RuntimeContext.phantom));
    writtenKeys.push(key);
  }

  const deletedKeys = Object.keys(priorHashes).filter(
    (key) => key.startsWith(DIRECTORY_STATES_PREFIX) && !(key in nextHashes),
  );

  if (deletedKeys.length > 0 && bucket.delete) {
    for (let offset = 0; offset < deletedKeys.length; offset += R2_DELETE_BATCH_SIZE) {
      const batch = deletedKeys.slice(offset, offset + R2_DELETE_BATCH_SIZE);

      yield* bucket.delete(batch).pipe(Effect.provide(RuntimeContext.phantom));
    }
  }

  if (writtenKeys.length > 0 || deletedKeys.length > 0 || priorManifest === null) {
    const manifest: DirectoryManifest = {
      version: 1,
      generatedAt: nowMs,
      hashes: nextHashes,
    };

    yield* bucket
      .put(DIRECTORY_MANIFEST_KEY, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { generatedAt: String(nowMs) },
      })
      .pipe(Effect.provide(RuntimeContext.phantom));
  }

  return {
    generatedAt: nowMs,
    writtenKeys,
    deletedKeys,
    skippedCount,
  } satisfies DirectorySyncResult;
});

export const syncDirectoryPagesFailOpen = (
  bucket: DirectoryBucket,
  nowOverride?: number,
): Effect.Effect<DirectorySyncResult | null, never, SqlClient.SqlClient> =>
  syncDirectoryPagesToR2(bucket, nowOverride).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Directory page R2 sync failed; continuing without failing ingestion", {
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(null)),
    ),
  );
