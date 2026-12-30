import { Effect } from "effect";
import { defaultEdgeCache, type EdgeCache } from "../infrastructure/document-cache.ts";
import { isVersionedKey } from "./objects.ts";
import type { SnapshotReader } from "./stored-object.ts";

const ORIGIN = "https://yard-snapshots.internal/";

/** A page can lag a new index by this much. */
const REPLACEABLE_SECONDS = 10;
const VERSIONED_SECONDS = 86_400;

/** Reads through the edge cache beside the Worker, which is several times closer than the bucket. */
export const edgeReader = (
  reader: SnapshotReader,
  cacheOf: () => EdgeCache | null = defaultEdgeCache,
): SnapshotReader => {
  const readAgain = Effect.fnUntraced(function* (key: string) {
    const cache = cacheOf();
    const bytes = yield* reader.read(key);
    const seconds = isVersionedKey(key) ? VERSIONED_SECONDS : REPLACEABLE_SECONDS;

    if (bytes && cache)
      yield* Effect.tryPromise(() =>
        cache.put(
          new Request(ORIGIN + key),
          new Response(Uint8Array.from(bytes), {
            headers: { "cache-control": `public, max-age=${seconds}` },
          }),
        ),
      ).pipe(Effect.ignore);

    return bytes;
  });

  return {
    readAgain,
    read: (key) =>
      Effect.tryPromise(async () => {
        const found = await cacheOf()?.match(new Request(ORIGIN + key));

        return found ? new Uint8Array(await found.arrayBuffer()) : null;
      }).pipe(
        Effect.orElseSucceed(() => null),
        Effect.flatMap((hit) => (hit ? Effect.succeed(hit) : readAgain(key))),
      ),
  };
};
