import { resolve } from "node:path";
import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import { Config, Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";

type HttpChunkRunnerRpc = {
  readonly runChunk: (
    body: string,
    authorization: string,
  ) => Effect.Effect<{ readonly status: number; readonly text: string }, RpcCallError>;
};

export class IngestionHttpRunner extends Cloudflare.Worker<
  IngestionHttpRunner,
  HttpChunkRunnerRpc
>()("IngestionHttpRunner") {}

const bundleEntry = resolve(import.meta.dirname, "../../dist/ingestion-http-runner.js");

export const IngestionHttpRunnerLive = IngestionHttpRunner.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const secret = yield* Config.Redacted("INGESTION_CONTAINER_SECRET").pipe(Effect.orDie);

    const tursoUrl = yield* Config.option(Config.NonEmptyString("TURSO_DATABASE_URL")).pipe(
      Effect.orDie,
    );

    const tursoToken = yield* Config.option(Config.Redacted("TURSO_AUTH_TOKEN")).pipe(Effect.orDie);

    const upstashUrl = yield* Config.option(Config.NonEmptyString("UPSTASH_REDIS_REST_URL")).pipe(
      Effect.orDie,
    );

    const upstashToken = yield* Config.option(Config.Redacted("UPSTASH_REDIS_REST_TOKEN")).pipe(
      Effect.orDie,
    );

    const blobToken = yield* Config.option(Config.Redacted("BLOB_READ_WRITE_TOKEN")).pipe(
      Effect.orDie,
    );

    const donorMirrorToken = yield* Config.option(Config.Redacted("PARALLEL_ORACLE_KEY")).pipe(
      Effect.orDie,
    );

    const donorMirrorUrl = yield* Config.option(
      Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL"),
    ).pipe(Effect.orDie);

    const appUrl = yield* Config.option(Config.NonEmptyString("NEXT_PUBLIC_APP_URL")).pipe(
      Effect.orDie,
    );

    return {
      name: "junkyard-index-ingestion-http-runner",
      main: bundleEntry,
      bundle: false,
      workersDev: false,
      compatibility: {
        date: "2026-09-08",
        flags: ["nodejs_compat" as const, "global_fetch_strictly_public" as const],
      },
      limits: { cpuMs: 300_000 },
      env: {
        SKIP_ENV_VALIDATION: "1",
        NEXT_PUBLIC_APP_URL: Option.getOrElse(appUrl, () => "https://junkyardindex.com"),
        INGESTION_CONTAINER_SECRET: secret,
        ...(Option.isSome(tursoUrl) ? { TURSO_DATABASE_URL: tursoUrl.value } : undefined),
        ...(Option.isSome(tursoToken) ? { TURSO_AUTH_TOKEN: tursoToken.value } : undefined),
        ...(Option.isSome(upstashUrl) ? { UPSTASH_REDIS_REST_URL: upstashUrl.value } : undefined),
        ...(Option.isSome(upstashToken)
          ? { UPSTASH_REDIS_REST_TOKEN: upstashToken.value }
          : undefined),
        ...(Option.isSome(blobToken) ? { BLOB_READ_WRITE_TOKEN: blobToken.value } : undefined),
        ...(Option.isSome(donorMirrorToken)
          ? {
              DONOR_PHOTO_MIRROR_TOKEN: donorMirrorToken.value,
              // Workers cannot fetch same-account *.workers.dev URLs (Error 1042);
              // route through the public custom domain with global_fetch_strictly_public.
              DONOR_PHOTO_MIRROR_URL: Option.getOrElse(donorMirrorUrl, () =>
                Option.getOrElse(appUrl, () => "https://junkyardindex.com"),
              ),
            }
          : undefined),
      },
    };
  }),
  Effect.succeed({
    fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })),
    ...IngestionHttpRunner.of({
      runChunk: () => Effect.succeed({ status: 501, text: "Unbundled placeholder" }),
    }),
  }),
);
