import { resolve } from "node:path";
import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect, Option, Redacted } from "effect";
import { HttpClientRequest } from "effect/http";
import {
  CONTAINER_INACTIVITY_TIMEOUT_MS,
  createContainerSlotLifecycle,
} from "./container-slot-lifecycle.ts";
import { resolveIngestionStage, stageWorkerUrl } from "./stage-isolation.ts";

// 1 GiB: a URG chunk with its three largest yards peaks near 600 MiB, and was
// killed at the 256 MiB of "lite".
const INSTANCE_TYPE = "basic" as const;

// Keep headroom above the 4 active Durable Object container slots
// (`pool-0`, `pool-1`, `pool-large-1`, `pool-large-2`), the dedicated
// post-deploy `"smoke"` slot, plus rollout overlap so Cloudflare Containers
// never rejects slot allocation with NoContainerInstanceError. Inactive slots
// bill $0, and stop() shuts down each slot as soon as its lane or smoke check
// finishes.
const MAX_INSTANCES = 7;

const IDLE_SHUTDOWN_MS = 60_000;

// Pin ingestion containers to US data centers so direct scrapes of US-only
// salvage yard origins avoid non-US geo-blocks without proxy egress overhead.
const PLACEMENT_CONSTRAINTS: Cloudflare.ContainerApplication.Constraints = {
  regions: ["ENAM", "WNAM"],
  jurisdiction: "us",
};

export const ingestionContainerProps = Effect.gen(function* () {
  const stageConfig = yield* resolveIngestionStage;
  const workerUrl = yield* stageWorkerUrl(stageConfig);
  const secret = yield* Config.Redacted("INGESTION_CONTAINER_SECRET");
  const browserbaseKey = yield* Config.option(Config.Redacted("BROWSERBASE_API_KEY"));

  const browserbaseProject = yield* Config.option(Config.NonEmptyString("BROWSERBASE_PROJECT_ID"));

  const hyperbrowserKey = yield* Config.option(Config.Redacted("HYPERBROWSER_API_KEY"));
  const kernelKey = yield* Config.option(Config.Redacted("KERNEL_API_KEY"));
  const tinyfishKey = yield* Config.option(Config.Redacted("TINYFISH_API_KEY"));
  const ingestionProxyUrl = yield* Config.option(Config.Redacted("INGESTION_PROXY_URL"));

  // Config reads "" as unset, so the raw variable is checked too.
  if (
    process.env.INGESTION_PROXY_URL?.trim() === "" ||
    Option.exists(ingestionProxyUrl, (url) => Redacted.value(url).trim() === "")
  ) {
    return yield* Effect.die(
      new Error(
        "INGESTION_PROXY_URL is set but blank, so the ingestion crawler was not deployed and the running one is unchanged. Set it to the proxy URL, or remove it to crawl without a proxy, then deploy again.",
      ),
    );
  }

  const boatApiKey = yield* Config.option(Config.Redacted("BOAT_API_KEY"));
  const boatSandbox = yield* Config.option(Config.NonEmptyString("BOAT_READER_SANDBOX_ID"));
  const boatToken = yield* Config.option(Config.Redacted("BOAT_READER_TOKEN"));
  const donorMirrorToken = yield* Config.option(Config.Redacted("PARALLEL_ORACLE_KEY"));
  const donorMirrorUrl = yield* Config.option(Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL"));
  const recordingsUrl = yield* Config.option(Config.NonEmptyString("INGESTION_RECORDINGS_URL"));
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
    publish: { repository: stageConfig.containerRepository },
    env: {
      PORT: "8080",
      SKIP_ENV_VALIDATION: "1",
      CONTAINER_IDLE_SHUTDOWN_MS: String(IDLE_SHUTDOWN_MS),
      NEXT_PUBLIC_APP_URL: Option.getOrElse(appUrl, () => "https://junkyardindex.com"),
      INGESTION_CONTAINER_SECRET: secret,
      INGESTION_WORKER_URL: workerUrl,
      INGESTION_RECORDINGS_URL: Option.getOrElse(recordingsUrl, () => workerUrl),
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
      ...(Option.isSome(tinyfishKey) ? { TINYFISH_API_KEY: tinyfishKey.value } : undefined),
      ...(Option.isSome(ingestionProxyUrl)
        ? { INGESTION_PROXY_URL: ingestionProxyUrl.value }
        : undefined),
      ...(Option.isSome(boatApiKey) ? { BOAT_API_KEY: boatApiKey.value } : undefined),
      ...(Option.isSome(boatSandbox) ? { BOAT_READER_SANDBOX_ID: boatSandbox.value } : undefined),
      ...(Option.isSome(boatToken) ? { BOAT_READER_TOKEN: boatToken.value } : undefined),
      ...(stageConfig.kind !== "preview" && Option.isSome(donorMirrorToken)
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
  Effect.gen(function* () {
    // At Cloudflare Durable Object runtime inside workerd, Alchemy's WorkerBridge
    // provides Stack (not Stage), and ContainerPlatform.bind evaluates this props
    // effect only to register the logical ID in the in-memory runtime stack.
    if (globalThis.__ALCHEMY_RUNTIME__) return {};

    return yield* ingestionContainerProps.pipe(Effect.orDie);
  }),
) {}

export class IngestionContainerBasic extends Cloudflare.Container<IngestionContainerBasic>()(
  "IngestionContainerBasic",
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return {};

    return yield* ingestionContainerProps.pipe(
      Effect.map((props) => ({ ...props, maxInstances: 120 })),
      Effect.orDie,
    );
  }),
) {}

const postContainer = (
  container: Pick<IngestionContainer, "getTcpPort">,
  path: string,
  body: string,
  authorization: string,
) =>
  Effect.gen(function* () {
    const { fetch: containerFetch } = yield* container.getTcpPort(8080);

    const response = yield* containerFetch(
      HttpClientRequest.post(`http://container${path}`).pipe(
        HttpClientRequest.setHeader("content-type", "application/json"),
        HttpClientRequest.setHeader("authorization", authorization),
        HttpClientRequest.bodyText(body),
      ),
    );

    return { status: response.status, text: yield* response.text };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed({ status: 503, text: `Ingestion container request failed: ${String(cause)}` }),
    ),
  );

const getContainerHealth = (container: Pick<IngestionContainer, "getTcpPort">) =>
  Effect.gen(function* () {
    const { fetch: containerFetch } = yield* container.getTcpPort(8080);
    const response = yield* containerFetch(HttpClientRequest.get("http://container/health"));

    return { status: response.status, text: yield* response.text };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed({
        status: 503,
        text: `Ingestion container health check failed: ${String(cause)}`,
      }),
    ),
  );

export class IngestionContainerRunner extends Cloudflare.DurableObject<IngestionContainerRunner>()(
  "IngestionContainerRunner",
  Effect.gen(function* () {
    const container = yield* IngestionContainer;

    const lifecycle = createContainerSlotLifecycle(
      {
        running: container.running,
        destroy: () => container.destroy(),
        release: (authorization) =>
          postContainer(container, "/browsers/release", "{}", authorization),
        setInactivityTimeout: (durationMs) => container.setInactivityTimeout(durationMs),
      },
      CONTAINER_INACTIVITY_TIMEOUT_MS,
    );

    return Effect.succeed({
      runChunk: (body: string, authorization: string) =>
        lifecycle.trackChunk(postContainer(container, "/crawl/chunk", body, authorization)),
      engineFetch: (body: string, authorization: string) =>
        lifecycle.trackChunk(postContainer(container, "/engine/fetch", body, authorization)),
      health: () => lifecycle.trackChunk(getContainerHealth(container)),
      stop: (authorization?: string) => lifecycle.stop(authorization),
    });
  }).pipe(
    Effect.provide(Cloudflare.Containers.layer(IngestionContainer, { enableInternet: true })),
  ),
) {}

export const AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS = 10 * 60_000;

const START_RUN_TIMEOUT = "30 seconds" as const;
const CHECKPOINT_AND_STOP_TIMEOUT = "35 seconds" as const;
const DESTROY_TIMEOUT = "15 seconds" as const;
const KEEP_ALIVE_TIMEOUT = "10 seconds" as const;

export class AutonomousContainerBasic extends Cloudflare.DurableObject<AutonomousContainerBasic>()(
  "AutonomousContainerBasic",
  Effect.gen(function* () {
    const container = yield* IngestionContainerBasic;

    const armInactivity = container
      .setInactivityTimeout(AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS)
      .pipe(Effect.timeout(KEEP_ALIVE_TIMEOUT), Effect.ignore);

    return Effect.succeed({
      startRun: (body: string, auth: string) =>
        armInactivity.pipe(
          Effect.andThen(
            postContainer(container, "/run/start", body, auth).pipe(
              Effect.timeout(START_RUN_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.succeed({
                  status: 503,
                  text: `Autonomous container startRun timed out or failed: ${String(cause)}`,
                }),
              ),
            ),
          ),
        ),
      keepAlive: () => armInactivity,
      checkpointAndStop: (auth: string) =>
        postContainer(container, "/run/checkpoint-and-stop", "{}", auth).pipe(
          Effect.timeout(CHECKPOINT_AND_STOP_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.succeed({
              status: 503,
              text: `Autonomous container checkpointAndStop timed out or failed: ${String(cause)}`,
            }),
          ),
        ),
      destroy: () => container.destroy().pipe(Effect.timeout(DESTROY_TIMEOUT), Effect.ignore),
    });
  }).pipe(
    Effect.provide(Cloudflare.Containers.layer(IngestionContainerBasic, { enableInternet: true })),
  ),
) {}

export const containerSecretHeader = (secret: Redacted.Redacted<string>) =>
  `Bearer ${Redacted.value(secret)}`;
