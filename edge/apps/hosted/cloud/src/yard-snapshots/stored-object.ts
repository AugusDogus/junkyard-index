import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { retrySiteAssetRead } from "../infrastructure/site-asset.ts";
import { SnapshotUnavailable, unpack } from "./objects.ts";

export interface SnapshotReader {
  readonly read: (key: string) => Effect.Effect<Uint8Array | null, unknown>;
  /** Reads past any copy, and replaces it. Present on a reader that keeps copies. */
  readonly readAgain?: (key: string) => Effect.Effect<Uint8Array | null, unknown>;
}

export const snapshotReader = (bucket: Pick<R2.ReadBucketClient, "get">): SnapshotReader => ({
  read: (key) =>
    retrySiteAssetRead(
      bucket.get(key).pipe(
        Effect.flatMap((object) => (object ? object.bytes() : Effect.succeed(null))),
        Effect.provide(RuntimeContext.phantom),
      ),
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
