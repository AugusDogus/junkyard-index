import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { crawlReceipts } from "./infrastructure/crawl-receipts.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import { receivePypNative } from "./pyp/native-ingress.ts";

export class NativeReceipts extends Cloudflare.Worker<NativeReceipts, {}>()("NativeReceipts") {}

const secretName = "PYP_NATIVE_ARCHIVE_KEY";
const validKey = Schema.Redacted(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)));

const uploadKey = Config.Redacted(secretName).pipe(
  Config.option,
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed(Option.none<typeof validKey.Type>()),
      onSome: (key) => Schema.decodeUnknownEffect(validKey)(key).pipe(Effect.map(Option.some)),
    }),
  ),
);

export default NativeReceipts.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const key = yield* uploadKey.pipe(Effect.orDie);

    return {
      name: "junkyard-index-native-receipts",
      main: import.meta.url,
      build: workerBuild,
      workersDev: Option.isSome(key),
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      env: Option.match(key, { onSome: (value) => ({ [secretName]: value }), onNone: () => ({}) }),
    };
  }),
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(crawlReceipts).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    return {
      fetch: Effect.gen(function* () {
        const key = yield* uploadKey.pipe(Effect.orDie);

        if (Option.isNone(key))
          return HttpServerResponse.empty({
            status: 404,
            headers: { "cache-control": "private, no-store" },
          });
        const request = yield* HttpServerRequest.HttpServerRequest;

        return yield* receivePypNative(request, key.value, {
          createIfAbsent: (path, bytes) =>
            bucket
              .put(path, bytes, { onlyIf: { etagDoesNotMatch: "*" } })
              .pipe(Effect.asVoid, Effect.provide(RuntimeContext.phantom)),
          readIfSize: (path, size) =>
            Effect.gen(function* () {
              const object = yield* bucket.get(path);

              if (!object || object.size !== size) return null;

              return yield* object.bytes();
            }).pipe(Effect.provide(RuntimeContext.phantom)),
        });
      }),
    };
  }),
);
