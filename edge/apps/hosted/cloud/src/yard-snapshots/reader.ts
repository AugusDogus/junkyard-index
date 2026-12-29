import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { YardSnapshotFormat } from "./format.ts";
import { SnapshotUnavailable, unpack } from "./objects.ts";

export { SnapshotUnavailable };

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
    message: `Snapshot object ${key} is missing. The next run rebuilds a missing index; check the snapshot Workers if this persists.`,
  });

export const readBytes = Effect.fnUntraced(function* (reader: SnapshotReader, key: string) {
  return (yield* reader.read(key)) ?? (yield* missing(key));
});

/** Reads an object and decodes it. */
export const readDecoded = Effect.fnUntraced(function* <A, E>(
  reader: SnapshotReader,
  key: string,
  decode: (text: string) => Effect.Effect<A, E>,
) {
  const open = (bytes: Uint8Array | null) =>
    bytes ? unpack(bytes).pipe(Effect.flatMap(decode)) : Effect.fail(missing(key));

  const found = open(yield* reader.read(key));
  const { readAgain } = reader;

  // A copy that is damaged, or stored by a version that wrote another shape, would otherwise fail
  // every page that needs it for as long as it is kept.
  return yield* readAgain
    ? found.pipe(Effect.catch(() => readAgain(key).pipe(Effect.flatMap(open))))
    : found;
});

/**
 * Decoded objects this isolate has already read, by key. An object never changes, so a kept copy
 * is always right. It holds finished values only: requests never wait on each other's reads.
 */
export function kept<A, E>(limit: number, decode: (text: string) => Effect.Effect<A, E>) {
  const values = new Map<string, A>();

  return Effect.fnUntraced(function* (reader: SnapshotReader, key: string) {
    const known = values.get(key);
    const value = known ?? (yield* readDecoded(reader, key, decode));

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
  readDecoded(reader, YardSnapshotFormat.indexKey, YardSnapshotFormat.decodeIndex);

export const createYardSnapshots = () => ({
  readIndex,
  readTaxonomy: kept(1, YardSnapshotFormat.decodeTaxonomy),
  readDirectory: kept(1, YardSnapshotFormat.decodeDirectory),
  readContext: kept(64, YardSnapshotFormat.decodeContext),
  // Up to 12,000 cars each, in an isolate with 128 MB.
  readCars: kept(2, YardSnapshotFormat.decodeCars),
});

/** One of the yard, chain and yard-make lists, current to the last sync. */
export const readSitemap = Effect.fnUntraced(function* <
  Name extends "hubs" | "makes" | "chains" | "legacyPypPaths",
>(reader: SnapshotReader, name: Name) {
  const { sitemapsKey, decodeSitemaps } = YardSnapshotFormat;
  const { [name]: list } = yield* readDecoded(reader, sitemapsKey, decodeSitemaps);

  if (list === null)
    return yield* new SnapshotUnavailable({
      message: `No ${name} list has been stored yet. The next sync adds it once it is published.`,
    });

  return list;
});
