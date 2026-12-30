import { Effect } from "effect";
import { YardSnapshotFormat } from "./format.ts";
import { SnapshotUnavailable } from "./objects.ts";
import { readBytes, readDecoded, snapshotReader, type SnapshotReader } from "./stored-object.ts";

export { SnapshotUnavailable };

export { readBytes, readDecoded, snapshotReader, type SnapshotReader };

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
