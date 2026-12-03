import { nativeBucket } from "./native-archive/bucket.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { pypReceipts } from "./infrastructure/pyp-receipts.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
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
      ...(yield* workerArtifact("PYP_RECEIVER", "native-receipts-worker.js", [
        "native-receipts-worker.js.map",
      ])),
      workersDev: Option.isSome(key),
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      env: Option.match(key, { onSome: (value) => ({ [secretName]: value }), onNone: () => ({}) }),
    };
  }),
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* pypReceipts).pipe(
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

        return yield* receivePypNative(request, key.value, nativeBucket(bucket));
      }),
    };
  }),
);
