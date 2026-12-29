import { Clock, Effect } from "effect";
import type { EdgeCache } from "../infrastructure/yard-document-cache.ts";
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

/** An edge cache in memory that honours `max-age` by the running clock. */
export const memoryEdgeCache = Effect.map(Clock.Clock, (clock): EdgeCache => {
  const copies = new Map<string, { readonly response: Response; readonly until: number }>();

  return {
    match: async (request) => {
      const copy = copies.get(request.url);

      return copy && clock.currentTimeMillisUnsafe() < copy.until
        ? copy.response.clone()
        : undefined;
    },
    put: async (request, response) => {
      const age = /max-age=(\d+)/u.exec(response.headers.get("cache-control") ?? "")?.[1];
      copies.set(request.url, {
        response,
        until: clock.currentTimeMillisUnsafe() + Number(age ?? 0) * 1_000,
      });
    },
  };
});
