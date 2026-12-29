import { resolve } from "node:path";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option } from "effect";
import { HttpClientRequest, HttpServerResponse } from "effect/http";
import { handoffSnapshots } from "./handoff-bucket.ts";
import { resolveIngestionStage } from "./stage-isolation.ts";

export const DEFAULT_HTTP_RUNNER_PLACEMENT_REGION = "aws:us-east-1";
export const RECORDINGS_BUCKET_BINDING_NAME = "RECORDINGS_BUCKET";

const INGESTION_HTTP_RUNNER_CHUNK_URL = "http://ingestion-http-runner/crawl/chunk";
const INGESTION_HTTP_RUNNER_ENGINE_FETCH_URL = "http://ingestion-http-runner/engine/fetch";

export const buildHttpRunnerChunkRequest = (body: string, authorization: string) =>
  HttpClientRequest.post(INGESTION_HTTP_RUNNER_CHUNK_URL).pipe(
    HttpClientRequest.setHeader("authorization", authorization),
    HttpClientRequest.bodyText(body, "application/json"),
  );

export const buildHttpRunnerEngineFetchRequest = (body: string, authorization: string) =>
  HttpClientRequest.post(INGESTION_HTTP_RUNNER_ENGINE_FETCH_URL).pipe(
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
  const stageConfig = yield* resolveIngestionStage;
  const secret = yield* Config.Redacted("INGESTION_CONTAINER_SECRET");
  const donorMirrorToken = yield* Config.option(Config.Redacted("PARALLEL_ORACLE_KEY"));
  const donorMirrorUrl = yield* Config.option(Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL"));
  const appUrl = yield* Config.option(Config.NonEmptyString("NEXT_PUBLIC_APP_URL"));
  const placementRegion = yield* Config.option(Config.NonEmptyString("CLOUD_PLACEMENT_REGION"));

  return {
    name: stageConfig.httpRunnerWorkerName,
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
      ...(stageConfig.kind !== "preview" && Option.isSome(donorMirrorToken)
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

type R2BucketBindTarget = {
  readonly bind: (
    sid: string,
    binding: {
      readonly bindings: Array<{
        readonly type: "r2_bucket";
        readonly name: string;
        readonly bucketName: Cloudflare.R2.Bucket["bucketName"];
      }>;
    },
  ) => Effect.Effect<void>;
};

export const bindHttpRunnerRecordingsBucket = <R, S>(
  bucketEffect: Effect.Effect<Cloudflare.R2.Bucket, never, R>,
  hostEffect: Effect.Effect<R2BucketBindTarget, never, S>,
) =>
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return;
    const self = yield* hostEffect;
    const bucket = yield* bucketEffect;
    yield* self.bind(RECORDINGS_BUCKET_BINDING_NAME, {
      bindings: [
        { type: "r2_bucket", name: RECORDINGS_BUCKET_BINDING_NAME, bucketName: bucket.bucketName },
      ],
    });
  });

export const IngestionHttpRunnerLive = IngestionHttpRunner.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return yield* ingestionHttpRunnerProps.pipe(Effect.orDie);
  }),
  Effect.gen(function* () {
    yield* bindHttpRunnerRecordingsBucket(handoffSnapshots, Cloudflare.Worker);

    return {
      fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })),
    };
  }),
);
