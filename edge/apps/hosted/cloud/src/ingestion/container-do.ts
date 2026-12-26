import { resolve } from "node:path";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Redacted } from "effect";
import { HttpClientRequest } from "effect/http";
import {
  CONTAINER_INACTIVITY_TIMEOUT_MS,
  createContainerSlotLifecycle,
} from "./container-slot-lifecycle.ts";

// 1 GiB: a URG chunk with its three largest yards peaks near 600 MiB, and was
// killed at the 256 MiB of "lite".
const INSTANCE_TYPE = "basic" as const;

// Keep headroom above the 4 active Durable Object container slots
// (`pool-0`, `pool-1`, `pool-large-1`, `pool-large-2`) plus rollout overlap so
// Cloudflare Containers never rejects slot allocation with
// NoContainerInstanceError. Inactive slots bill $0, and stop() shuts down each
// slot as soon as its lane finishes.
const MAX_INSTANCES = 6;

const IDLE_SHUTDOWN_MS = 60_000;

// Pin ingestion containers to US data centers so direct scrapes of US-only
// salvage yard origins avoid non-US geo-blocks without proxy egress overhead.
const PLACEMENT_CONSTRAINTS: Cloudflare.ContainerApplication.Constraints = {
  regions: ["ENAM", "WNAM"],
  jurisdiction: "us",
};

export const ingestionContainerProps = Effect.gen(function* () {
  const secret = yield* Config.Redacted("INGESTION_CONTAINER_SECRET");
  const tursoUrl = yield* Config.option(Config.NonEmptyString("TURSO_DATABASE_URL"));
  const tursoToken = yield* Config.option(Config.Redacted("TURSO_AUTH_TOKEN"));
  const upstashUrl = yield* Config.option(Config.NonEmptyString("UPSTASH_REDIS_REST_URL"));
  const upstashToken = yield* Config.option(Config.Redacted("UPSTASH_REDIS_REST_TOKEN"));
  const browserbaseKey = yield* Config.option(Config.Redacted("BROWSERBASE_API_KEY"));

  const browserbaseProject = yield* Config.option(Config.NonEmptyString("BROWSERBASE_PROJECT_ID"));

  const hyperbrowserKey = yield* Config.option(Config.Redacted("HYPERBROWSER_API_KEY"));
  const kernelKey = yield* Config.option(Config.Redacted("KERNEL_API_KEY"));
  const ingestionProxyUrl = yield* Config.option(Config.Redacted("INGESTION_PROXY_URL"));
  const boatApiKey = yield* Config.option(Config.Redacted("BOAT_API_KEY"));
  const boatSandbox = yield* Config.option(Config.NonEmptyString("BOAT_READER_SANDBOX_ID"));
  const boatToken = yield* Config.option(Config.Redacted("BOAT_READER_TOKEN"));
  const blobToken = yield* Config.option(Config.Redacted("BLOB_READ_WRITE_TOKEN"));
  const donorMirrorToken = yield* Config.option(Config.Redacted("PARALLEL_ORACLE_KEY"));
  const donorMirrorUrl = yield* Config.option(Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL"));
  const appUrl = yield* Config.option(Config.NonEmptyString("NEXT_PUBLIC_APP_URL"));
  const hollanderYards = yield* Config.option(Config.NonEmptyString("HOLLANDER_NATIVE_YARDS"));

  const repoRoot = resolve(import.meta.dirname, "../../../../../..");

  return {
    context: repoRoot,
    dockerfile: resolve(repoRoot, "scripts/ingestion-container/Dockerfile"),
    instanceType: INSTANCE_TYPE,
    maxInstances: MAX_INSTANCES,
    constraints: PLACEMENT_CONSTRAINTS,
    ports: [{ name: "http", port: 8080 }],
    publish: { repository: "junkyard-index-ingestion" },
    env: {
      PORT: "8080",
      SKIP_ENV_VALIDATION: "1",
      CONTAINER_IDLE_SHUTDOWN_MS: String(IDLE_SHUTDOWN_MS),
      NEXT_PUBLIC_APP_URL: Option.getOrElse(appUrl, () => "https://junkyardindex.com"),
      INGESTION_CONTAINER_SECRET: secret,
      ...(Option.isSome(tursoUrl) ? { TURSO_DATABASE_URL: tursoUrl.value } : undefined),
      ...(Option.isSome(tursoToken) ? { TURSO_AUTH_TOKEN: tursoToken.value } : undefined),
      ...(Option.isSome(upstashUrl) ? { UPSTASH_REDIS_REST_URL: upstashUrl.value } : undefined),
      ...(Option.isSome(upstashToken)
        ? { UPSTASH_REDIS_REST_TOKEN: upstashToken.value }
        : undefined),
      ...(Option.isSome(browserbaseKey)
        ? { BROWSERBASE_API_KEY: browserbaseKey.value }
        : undefined),
      ...(Option.isSome(browserbaseProject)
        ? { BROWSERBASE_PROJECT_ID: browserbaseProject.value }
        : undefined),
      ...(Option.isSome(hyperbrowserKey)
        ? { HYPERBROWSER_API_KEY: hyperbrowserKey.value }
        : undefined),
      ...(Option.isSome(kernelKey) ? { KERNEL_API_KEY: kernelKey.value } : undefined),
      ...(Option.isSome(ingestionProxyUrl)
        ? { INGESTION_PROXY_URL: ingestionProxyUrl.value }
        : undefined),
      ...(Option.isSome(boatApiKey) ? { BOAT_API_KEY: boatApiKey.value } : undefined),
      ...(Option.isSome(boatSandbox) ? { BOAT_READER_SANDBOX_ID: boatSandbox.value } : undefined),
      ...(Option.isSome(boatToken) ? { BOAT_READER_TOKEN: boatToken.value } : undefined),
      ...(Option.isSome(blobToken) ? { BLOB_READ_WRITE_TOKEN: blobToken.value } : undefined),
      ...(Option.isSome(donorMirrorToken)
        ? {
            DONOR_PHOTO_MIRROR_TOKEN: donorMirrorToken.value,
            DONOR_PHOTO_MIRROR_URL: Option.getOrElse(
              donorMirrorUrl,
              () =>
                "https://junkyard-index-rewrite-api-production-ogf6mfjcwijwgivh.augusdogus.workers.dev",
            ),
          }
        : undefined),
      ...(Option.isSome(hollanderYards)
        ? { HOLLANDER_NATIVE_YARDS: hollanderYards.value }
        : undefined),
    },
  };
});

export class IngestionContainer extends Cloudflare.Container<IngestionContainer>()(
  "IngestionContainer",
  ingestionContainerProps,
) {}

export class IngestionContainerRunner extends Cloudflare.DurableObject<IngestionContainerRunner>()(
  "IngestionContainerRunner",
  Effect.gen(function* () {
    const container = yield* IngestionContainer;

    const lifecycle = createContainerSlotLifecycle(
      {
        running: container.running,
        destroy: () => container.destroy(),
        setInactivityTimeout: (durationMs) => container.setInactivityTimeout(durationMs),
      },
      CONTAINER_INACTIVITY_TIMEOUT_MS,
    );

    return Effect.succeed({
      runChunk: (body: string, authorization: string) =>
        lifecycle
          .trackChunk(
            Effect.gen(function* () {
              const { fetch: containerFetch } = yield* container.getTcpPort(8080);

              const response = yield* containerFetch(
                HttpClientRequest.post("http://container/crawl/chunk").pipe(
                  HttpClientRequest.setHeader("content-type", "application/json"),
                  HttpClientRequest.setHeader("authorization", authorization),
                  HttpClientRequest.bodyText(body),
                ),
              );

              const text = yield* response.text;

              return { status: response.status, text };
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.succeed({
                status: 503,
                text: `Ingestion container request failed: ${String(cause)}`,
              }),
            ),
          ),
      stop: () => lifecycle.stop(),
    });
  }).pipe(
    Effect.provide(Cloudflare.Containers.layer(IngestionContainer, { enableInternet: true })),
  ),
) {}

export const containerSecretHeader = (secret: Redacted.Redacted<string>) =>
  `Bearer ${Redacted.value(secret)}`;
