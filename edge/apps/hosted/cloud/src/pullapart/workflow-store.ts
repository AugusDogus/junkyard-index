import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { workflowError } from "./workflow-run.ts";

const maxBytes = 16 * 1024 * 1024;

export const objectDigest = (body: Uint8Array | string) =>
  createHash("sha256").update(body).digest("hex");

export function workflowStore(bucket: R2.ReadWriteBucketClient) {
  const read = (key: string) =>
    Effect.gen(function* () {
      const object = yield* bucket.get(key);

      if (!object || object.size < 1 || object.size > maxBytes)
        return yield* workflowError("Missing or oversized Pull-A-Part staging object at " + key);
      const bytes = yield* object.bytes();
      const digest = objectDigest(bytes);

      if (bytes.byteLength !== object.size || digest !== object.customMetadata?.sha256)
        return yield* workflowError("Pull-A-Part staging object size or digest mismatch at " + key);

      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => workflowError("Invalid Pull-A-Part staging UTF-8 at " + key),
      });

      return { text, digest };
    }).pipe(Effect.provide(RuntimeContext.phantom));

  return {
    exists: (key: string) =>
      bucket.head(key).pipe(
        Effect.provide(RuntimeContext.phantom),
        Effect.map((object) => object !== null),
      ),
    put: (key: string, value: string) =>
      Effect.gen(function* () {
        if (Buffer.byteLength(value) > maxBytes)
          return yield* workflowError("Pull-A-Part staging byte limit exceeded at " + key);
        const digest = objectDigest(value);

        const created = yield* bucket.put(key, value, {
          onlyIf: { etagDoesNotMatch: "*" },
          customMetadata: { sha256: digest },
        });

        if (!created && (yield* read(key)).digest !== digest)
          return yield* workflowError("Conflicting immutable Pull-A-Part staging object at " + key);

        return digest;
      }).pipe(Effect.provide(RuntimeContext.phantom)),
    get: <A, I>(key: string, schema: Schema.Codec<A, I>, expected?: string) =>
      Effect.gen(function* () {
        const object = yield* read(key);

        if (expected !== undefined && expected !== object.digest)
          return yield* workflowError("Pull-A-Part checkpoint digest changed at " + key);

        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema), {
          onExcessProperty: "error",
        })(object.text);
      }),
  };
}
