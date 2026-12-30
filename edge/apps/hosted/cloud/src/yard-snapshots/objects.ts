import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Option, Schema } from "effect";
import type { SnapshotStore } from "./sync.ts";

/** Change the version with any change to what an object holds. The deploy fills the new prefix. */
export const SNAPSHOTS = "yard-snapshots/v1/";

export class SnapshotUnavailable extends Schema.TaggedError<SnapshotUnavailable>()(
  "SnapshotUnavailable",
  { message: Schema.String },
) {}

export const pack = (text: string) => Uint8Array.from(gzipSync(text));

export const unpack = (bytes: Uint8Array) =>
  Effect.try({
    try: () => gunzipSync(bytes).toString("utf8"),
    catch: () => new SnapshotUnavailable({ message: "A snapshot object is not valid gzip." }),
  });

/** Content that has not changed keeps its key. A retired key never comes back, so it is safe to delete. */
export function versionedKey(folder: string, text: string, prior: string | null, now: number) {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 24);

  return prior?.startsWith(folder + "/") && prior.endsWith(`-${hash}`)
    ? prior
    : `${folder}/${now}-${hash}`;
}

/** The same for two keys of one folder with the same content, whenever they were made. */
export const contentOf = (key: string) => key.replace(/\/\d+-(?=[0-9a-f]{24}$)/u, "/");

/**
 * Whether a key names content that can never change. Only `versionedKey` makes such keys, so
 * anything else, such as a new index, counts as replaceable.
 */
export const isVersionedKey = (key: string) => /\/\d+-[0-9a-f]{24}$/u.test(key);

const RetiredObjects = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ key: Schema.NonEmptyString, at: Schema.Finite })),
);

/** Every object an index stopped naming that is still in storage. */
export const readRetired = Effect.fnUntraced(function* (
  reader: Pick<SnapshotStore, "read">,
  listKey: string,
) {
  const stored = yield* reader.read(listKey);

  return stored
    ? yield* unpack(stored).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(RetiredObjects)),
        Effect.option,
        Effect.map(Option.getOrElse(() => [])),
      )
    : [];
});

/** Longer than any page render that could still be holding the index that named an object. */
const RETIRED_FOR_MS = DAY_MS;

/** The most keys R2 deletes in one call. */
const DELETE_LIMIT = 1_000;

/**
 * Deletes objects no index has named for a day. Call it only after an index is replaced, with the
 * objects the old and the new one name. The list lives outside the index, which every page reads.
 * It cannot fail its caller: what it could not delete stays listed for the next run.
 */
export const cleanUp = Effect.fnUntraced(
  function* (
    store: SnapshotStore,
    listKey: string,
    before: ReadonlySet<string>,
    after: ReadonlySet<string>,
    now: number,
  ) {
    const listed = yield* readRetired(store, listKey);

    const retired = [
      ...listed.filter(({ key }) => !after.has(key)),
      ...[...before].flatMap((key) => (after.has(key) ? [] : [{ key, at: now }])),
    ];

    const expired = retired.flatMap(({ key, at }) => (now - at > RETIRED_FOR_MS ? [key] : []));
    const deleted = new Set<string>();

    for (let start = 0; start < expired.length; start += DELETE_LIMIT) {
      const batch = expired.slice(start, start + DELETE_LIMIT);

      const removed = yield* store.remove(batch).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not delete retired snapshots; the next run retries", cause).pipe(
            Effect.as(false),
          ),
        ),
      );

      if (removed) for (const key of batch) deleted.add(key);
    }

    yield* store.write(
      listKey,
      pack(JSON.stringify(retired.filter(({ key }) => !deleted.has(key)))),
    );
  },
  Effect.catchCause((cause) => Effect.logWarning("Snapshot cleanup did not finish", cause)),
);
