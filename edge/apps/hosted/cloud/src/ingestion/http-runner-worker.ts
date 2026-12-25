import { resolve } from "node:path";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option } from "effect";
import { HttpClientRequest, HttpServerResponse } from "effect/http";

export const DEFAULT_HTTP_RUNNER_PLACEMENT_REGION = "aws:us-east-1";

const INGESTION_HTTP_RUNNER_CHUNK_URL = "http://ingestion-http-runner/crawl/chunk";

export const buildHttpRunnerChunkRequest = (body: string, authorization: string) =>
  HttpClientRequest.post(INGESTION_HTTP_RUNNER_CHUNK_URL).pipe(
    HttpClientRequest.setHeader("authorization", authorization),
    HttpClientRequest.bodyText(body, "application/json"),
  );

// Expose only the default HTTP `fetch()` surface (empty RPC shape) so callers
// cannot accidentally invoke the HTTP runner via Service Binding RPC, which
// bypasses Cloudflare Workers `placement` and runs on the caller's colo.
export class IngestionHttpRunner extends Cloudflare.Worker<IngestionHttpRunner, {}>()(
  "IngestionHttpRunner",
) {}

const bundleEntry = resolve(import.meta.dirname, "../../dist/ingestion-http-runner.js");

export const ingestionHttpRunnerProps = Effect.gen(function* () {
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

  const donorMirrorUrl = yield* Config.option(Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL")).pipe(
    Effect.orDie,
  );

  const appUrl = yield* Config.option(Config.NonEmptyString("NEXT_PUBLIC_APP_URL")).pipe(
    Effect.orDie,
  );

  const placementRegion = yield* Config.option(
    Config.NonEmptyString("CLOUD_PLACEMENT_REGION"),
  ).pipe(Effect.orDie);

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
    // Pin the pure-HTTP crawler Worker to US East so cron passes triggered on
    // non-US colos route chunk crawls through a US colo (IAD) via HTTP Service
    // Binding fetch() instead of hitting US-only salvage yard geo-blocks.
    placement: {
      region: Option.getOrElse(placementRegion, () => DEFAULT_HTTP_RUNNER_PLACEMENT_REGION),
    },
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
});

export const IngestionHttpRunnerLive = IngestionHttpRunner.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return yield* ingestionHttpRunnerProps;
  }),
  Effect.succeed({
    fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })),
  }),
);
