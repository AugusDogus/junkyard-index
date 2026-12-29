import { Effect } from "effect";
import type { SnapshotStore } from "./sync.ts";

/** A snapshot bucket in memory, for tests and local checks. */
export function memorySnapshotStore() {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly etag: string }>();
  const reads: string[] = [];
  let version = 0;

  const set = (key: string, bytes: Uint8Array) => {
    version += 1;
    objects.set(key, { bytes: Uint8Array.from(bytes), etag: String(version) });
  };

  const store: SnapshotStore = {
    read: (key) =>
      Effect.sync(() => {
        reads.push(key);

        return objects.get(key)?.bytes ?? null;
      }),
    head: (key) => Effect.sync(() => objects.get(key)?.etag ?? null),
    write: (key, bytes) => Effect.sync(() => set(key, bytes)),
    swap: (key, bytes, etag) =>
      Effect.sync(() => {
        if ((objects.get(key)?.etag ?? null) !== etag) return false;
        set(key, bytes);

        return true;
      }),
    remove: (keys) =>
      Effect.sync(() => {
        // R2 refuses the whole call.
        if (keys.length > 1_000) throw new Error("DeleteObjects takes at most 1000 keys.");

        for (const key of keys) objects.delete(key);
      }),
  };

  return { store, objects, reads };
}
