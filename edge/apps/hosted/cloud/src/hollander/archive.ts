import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { digestBytes, type HollanderArchive } from "@junkyard-index/crawlers/hollander-archive";

export function hollanderArchive(bucket: R2.ReadWriteBucketClient): HollanderArchive {
  const read = (key: string, maxBytes: number) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const object = yield* bucket.get(key);

        if (!object || object.size < 1 || object.size > maxBytes)
          return yield* Effect.fail(
            new Error("Hollander archive object missing or oversized: " + key),
          );
        const bytes = yield* object.bytes();

        if (bytes.byteLength !== object.size)
          return yield* Effect.fail(new Error("Incomplete Hollander archive object: " + key));

        return bytes;
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    );

  return {
    read,
    putIfAbsent: async (key, bytes) => {
      const sha256 = digestBytes(bytes);

      const created = await Effect.runPromise(
        bucket
          .put(key, bytes, {
            onlyIf: { etagDoesNotMatch: "*" },
            sha256,
          })
          .pipe(Effect.provide(RuntimeContext.phantom)),
      );

      if (!created && digestBytes(await read(key, bytes.byteLength)) !== sha256)
        throw new Error("Conflicting immutable Hollander staging object: " + key);
    },
  };
}
