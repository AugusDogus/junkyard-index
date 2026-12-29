import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { snapshotReader } from "./reader.ts";
import type { SnapshotStore } from "./sync.ts";

export const snapshotStore = (bucket: R2.ReadWriteBucketClient): SnapshotStore => ({
  ...snapshotReader(bucket),
  head: (key) =>
    bucket.head(key).pipe(
      Effect.map((object) => object?.etag ?? null),
      Effect.provide(RuntimeContext.phantom),
    ),
  write: (key, bytes) =>
    bucket.put(key, bytes).pipe(Effect.provide(RuntimeContext.phantom), Effect.asVoid),
  swap: (key, bytes, etag) =>
    bucket
      .put(key, bytes, {
        onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
      })
      .pipe(
        Effect.map((stored) => stored !== null),
        Effect.provide(RuntimeContext.phantom),
      ),
  remove: (keys) => bucket.delete([...keys]).pipe(Effect.provide(RuntimeContext.phantom)),
});
