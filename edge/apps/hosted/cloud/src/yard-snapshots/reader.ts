import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { YardSnapshotFormat } from "./format.ts";
import { SnapshotUnavailable, unpack } from "./objects.ts";

export interface SnapshotReader {
  readonly read: (key: string) => Effect.Effect<Uint8Array | null, unknown>;
  /** Reads past any copy, and replaces it. Present on a reader that keeps copies. */
  readonly readAgain?: (key: string) => Effect.Effect<Uint8Array | null, unknown>;
}

export const snapshotReader = (bucket: Pick<R2.ReadBucketClient, "get">): SnapshotReader => ({
  read: (key) =>
    bucket.get(key).pipe(
      Effect.flatMap((object) => (object ? object.bytes() : Effect.succeed(null))),
      Effect.provide(RuntimeContext.phantom),
    ),
});

const missing = (key: string) =>
  new SnapshotUnavailable({
    message: `Yard snapshot object ${key} is missing. The next sync rebuilds a missing index; check the snapshot Worker if this persists.`,
  });

const readText = Effect.fnUntraced(function* (reader: SnapshotReader, key: string) {
  const bytes = yield* reader.read(key);

  if (!bytes) return yield* missing(key);
  const { readAgain } = reader;

  // A damaged copy would otherwise fail every page that needs it for as long as it is kept.
  return yield* readAgain
    ? unpack(bytes).pipe(
        Effect.catch(() =>
          readAgain(key).pipe(
            Effect.flatMap((fresh) => (fresh ? unpack(fresh) : Effect.fail(missing(key)))),
          ),
        ),
      )
    : unpack(bytes);
});

/**
 * Decoded objects this isolate has already read, by key. An object never changes, so a kept copy
 * is always right. It holds finished values only: requests never wait on each other's reads.
 */
function kept<A, E>(limit: number, decode: (text: string) => Effect.Effect<A, E>) {
  const values = new Map<string, A>();

  return Effect.fnUntraced(function* (reader: SnapshotReader, key: string) {
    const known = values.get(key);
    const value = known ?? (yield* decode(yield* readText(reader, key)));

    values.delete(key);
    values.set(key, value);

    for (const oldest of values.keys()) {
      if (values.size <= limit) break;
      values.delete(oldest);
    }

    return value;
  });
}

/** Never kept between requests. The index is what decides which version is current. */
const readIndex = (reader: SnapshotReader) =>
  readText(reader, YardSnapshotFormat.indexKey).pipe(
    Effect.flatMap(YardSnapshotFormat.decodeIndex),
  );

export const createYardSnapshots = () => ({
  readIndex,
  readTaxonomy: kept(1, YardSnapshotFormat.decodeTaxonomy),
  readContext: kept(64, YardSnapshotFormat.decodeContext),
  // Up to 12,000 cars each, in an isolate with 128 MB.
  readCars: kept(2, YardSnapshotFormat.decodeCars),
});
