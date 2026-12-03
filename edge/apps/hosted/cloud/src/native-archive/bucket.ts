import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect, type Stream } from "effect";

export function nativeBucket(bucket: R2.ReadWriteBucketClient) {
  return {
    createIfAbsent: (key: string, bytes: Uint8Array) =>
      bucket
        .put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } })
        .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom)),
    ...nativeBucketReader(bucket),
  };
}

export function nativeBucketReader(bucket: R2.ReadBucketClient) {
  return {
    readIfSize: (key: string, bytes: number) =>
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size !== bytes) return null;

        return yield* object.bytes();
      }).pipe(Effect.provide(RuntimeContext.phantom)),
  };
}

export function largeCardBucket(bucket: R2.ReadWriteBucketClient) {
  return {
    head: (key: string) =>
      bucket.raw.pipe(
        Effect.flatMap((raw) => Effect.tryPromise(() => raw.head(key))),
        Effect.provide(RuntimeContext.phantom),
      ),
    create: (
      key: string,
      body: Stream.Stream<Uint8Array, Error>,
      contentLength: number,
      sha256: string,
      receipt: string,
    ) =>
      bucket
        .put(key, body, {
          onlyIf: { etagDoesNotMatch: "*" },
          contentLength,
          sha256,
          customMetadata: { receipt },
        })
        .pipe(
          Effect.map((created) => created !== null),
          Effect.provide(RuntimeContext.phantom),
        ),
  };
}
