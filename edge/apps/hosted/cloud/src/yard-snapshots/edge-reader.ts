import { Effect } from "effect";
import { defaultEdgeCache, type EdgeCache } from "../infrastructure/yard-document-cache.ts";
import { YardSnapshotFormat } from "./format.ts";
import type { SnapshotReader } from "./reader.ts";

const ORIGIN = "https://yard-snapshots.internal/";

/** A page can lag a sync by this much. Every other object is immutable and never goes stale. */
const INDEX_SECONDS = 10;
const OBJECT_SECONDS = 86_400;

/** Reads through the edge cache beside the Worker, which is several times closer than the bucket. */
export const edgeReader = (
  reader: SnapshotReader,
  cacheOf: () => EdgeCache | null = defaultEdgeCache,
): SnapshotReader => ({
  read: Effect.fnUntraced(function* (key) {
    const cache = cacheOf();
    const request = new Request(ORIGIN + key);

    const hit = yield* Effect.tryPromise(async () => {
      const found = await cache?.match(request);

      return found ? new Uint8Array(await found.arrayBuffer()) : null;
    }).pipe(Effect.orElseSucceed(() => null));

    if (hit) return hit;
    const bytes = yield* reader.read(key);
    const seconds = key === YardSnapshotFormat.indexKey ? INDEX_SECONDS : OBJECT_SECONDS;

    if (bytes && cache)
      yield* Effect.tryPromise(() =>
        cache.put(
          request,
          new Response(Uint8Array.from(bytes), {
            headers: { "cache-control": `public, max-age=${seconds}` },
          }),
        ),
      ).pipe(Effect.ignore);

    return bytes;
  }),
});
