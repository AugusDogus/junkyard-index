import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";

export function nativeBucket(bucket: R2.ReadWriteBucketClient) {
  return {
    createIfAbsent: (key: string, bytes: Uint8Array) =>
      bucket
        .put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } })
        .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom)),
    ...nativeReadBucket(bucket),
  };
}

export function nativeReadBucket(bucket: R2.ReadBucketClient) {
  return {
    readIfSize: (key: string, bytes: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size !== bytes) return null;

        return yield* object.bytes();
      }).pipe(Effect.provide(RuntimeContext.phantom)),
  };
}
