import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import { AlchemyContext, InstanceId, RuntimeContext, Stack, Stage } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { DockerLive } from "alchemy/Docker";
import * as Provider from "alchemy/Provider";
import { ConfigProvider, Context, Effect, Layer, Match, Predicate, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS,
  AutonomousContainerBasic,
  IngestionContainer,
  IngestionContainerBasic,
  IngestionContainerRunner,
  ingestionContainerProps,
} from "./container-do.ts";

const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

const TEST_PREPUSHED_IMAGE = `registry.cloudflare.com/${TEST_ACCOUNT_ID}/junkyard-index-ingestion@sha256:${"a".repeat(64)}`;

const WireConstraints = Schema.Struct({
  regions: Schema.optional(Schema.Array(Schema.String)),
  jurisdiction: Schema.optional(Schema.String),
  tier: Schema.optional(Schema.Number),
  tiers: Schema.optional(Schema.Array(Schema.Number)),
});

const WireConfiguration = Schema.Struct({
  image: Schema.String,
  instance_type: Schema.String,
  ports: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        port: Schema.Number,
      }),
    ),
  ),
  environment_variables: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        value: Schema.String,
      }),
    ),
  ),
});

const WireContainerRequest = Schema.Struct({
  name: Schema.optional(Schema.String),
  instances: Schema.Number,
  max_instances: Schema.Number,
  scheduling_policy: Schema.String,
  constraints: WireConstraints,
  configuration: WireConfiguration,
});

type WireContainerRequestType = typeof WireContainerRequest.Type;

interface CapturedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body: string;
}

const decodeWireBody = Schema.decodeUnknownSync(Schema.fromJsonString(WireContainerRequest));

function buildContainerResponse(
  applicationId: string,
  name: string,
  payload: WireContainerRequestType,
  version: number,
) {
  return {
    success: true,
    errors: [],
    messages: [],
    result: {
      id: applicationId,
      name,
      account_id: TEST_ACCOUNT_ID,
      scheduling_policy: payload.scheduling_policy,
      instances: payload.instances,
      max_instances: payload.max_instances,
      constraints: payload.constraints,
      affinities: null,
      configuration: payload.configuration,
      durable_objects: null,
      created_at: "2026-12-25T00:00:00Z",
      version,
    },
  };
}

function makeFakeCloudflareHttpClient(
  captured: CapturedRequest[],
  existingApplication: {
    readonly id: string;
    readonly name: string;
    readonly version: number;
    readonly constraints: typeof WireConstraints.Type;
    readonly configuration: typeof WireConfiguration.Type;
    readonly maxInstances: number;
  } | null,
) {
  let currentApplication = existingApplication;

  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const body = Match.value(request.body).pipe(
        Match.tag("Uint8Array", (bytes) => new TextDecoder().decode(bytes.body)),
        Match.orElse(() => ""),
      );

      captured.push({
        method: request.method,
        pathname: url.pathname,
        body,
      });

      const listPath = `/client/v4/accounts/${TEST_ACCOUNT_ID}/containers/applications`;

      if (request.method === "GET" && url.pathname === listPath) {
        const items =
          currentApplication === null
            ? []
            : [
                buildContainerResponse(
                  currentApplication.id,
                  currentApplication.name,
                  {
                    name: currentApplication.name,
                    instances: 0,
                    max_instances: currentApplication.maxInstances,
                    scheduling_policy: "default",
                    constraints: currentApplication.constraints,
                    configuration: currentApplication.configuration,
                  },
                  currentApplication.version,
                ).result,
              ];

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: items,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      }

      if (request.method === "POST" && url.pathname === listPath) {
        const parsed = decodeWireBody(body);
        const appName = parsed.name ?? "junkyard-index-ingestion-test";

        currentApplication = {
          id: "app-created-1",
          name: appName,
          version: 1,
          constraints: parsed.constraints,
          configuration: parsed.configuration,
          maxInstances: parsed.max_instances,
        };

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify(buildContainerResponse("app-created-1", appName, parsed, 1)),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      }

      if (
        request.method === "GET" &&
        currentApplication !== null &&
        url.pathname === `${listPath}/${currentApplication.id}`
      ) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify(
                buildContainerResponse(
                  currentApplication.id,
                  currentApplication.name,
                  {
                    name: currentApplication.name,
                    instances: 0,
                    max_instances: currentApplication.maxInstances,
                    scheduling_policy: "default",
                    constraints: currentApplication.constraints,
                    configuration: currentApplication.configuration,
                  },
                  currentApplication.version,
                ),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      }

      if (
        request.method === "PATCH" &&
        currentApplication !== null &&
        url.pathname === `${listPath}/${currentApplication.id}`
      ) {
        const parsed = decodeWireBody(body);
        const nextVersion = currentApplication.version + 1;

        currentApplication = {
          id: currentApplication.id,
          name: currentApplication.name,
          version: nextVersion,
          constraints: parsed.constraints,
          configuration: parsed.configuration,
          maxInstances: parsed.max_instances,
        };

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify(
                buildContainerResponse(
                  currentApplication.id,
                  currentApplication.name,
                  parsed,
                  nextVersion,
                ),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      }

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 7003, message: `Unexpected ${request.method} ${url.pathname}` }],
              messages: [],
              result: null,
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          ),
        ),
      );
    }),
  );
}

function makeProviderTestLayer(httpClientLayer: Layer.Layer<HttpClient.HttpClient>) {
  const baseServices = Layer.mergeAll(
    NodeServices.layer,
    httpClientLayer,
    CloudflareCredentials.fromApiToken({ apiToken: "test-cf-token" }),
    Layer.succeed(
      Cloudflare.CloudflareEnvironment,
      Effect.succeed({
        type: "apiToken",
        apiToken: Redacted.make("test-cf-token"),
        accountId: TEST_ACCOUNT_ID,
        source: { type: "env" },
      }),
    ),
    Layer.succeed(AlchemyContext, {
      dotAlchemy: resolve(import.meta.dirname, "../../.alchemy"),
      dev: false,
      adopt: false,
    }),
    Layer.succeed(Stack, {
      name: "junkyard-index",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    }),
    Layer.succeed(Stage, "test"),
    Layer.succeed(InstanceId, "test-instance-id"),
  );

  const dockerLayer = DockerLive.pipe(Layer.provide(baseServices));

  return Cloudflare.Containers.LiveContainerProvider().pipe(
    Layer.provideMerge(Layer.mergeAll(baseServices, dockerLayer)),
  );
}

const noopSession = {
  note: () => Effect.void,
  emit: () => Effect.void,
  done: () => Effect.void,
};

describe("IngestionContainer proxy setting", () => {
  const load = (env: Record<string, string>) =>
    ingestionContainerProps.pipe(
      Effect.provideService(Stage, "production"),
      Effect.provide(
        ConfigProvider.layer(
          // The provider a deploy uses; it reads "" as unset.
          ConfigProvider.fromEnv({
            env: { INGESTION_CONTAINER_SECRET: "test-ingestion-secret", ...env },
          }),
        ),
      ),
      Effect.runPromise,
    );

  it.each(["", "   "])("refuses to deploy with a blank value %j", async (value) => {
    const previous = process.env.INGESTION_PROXY_URL;
    process.env.INGESTION_PROXY_URL = value;

    try {
      await expect(load({ INGESTION_PROXY_URL: value })).rejects.toThrow("set but blank");
    } finally {
      if (previous === undefined) delete process.env.INGESTION_PROXY_URL;
      else process.env.INGESTION_PROXY_URL = previous;
    }
  });

  it("deploys without one when it is unset", async () => {
    expect("INGESTION_PROXY_URL" in (await load({})).env).toBe(false);
  });
});

describe("IngestionContainer placement constraints", () => {
  it("pins IngestionContainer to US regions and jurisdiction while preserving basic sizing and config", async () => {
    const props = await Effect.runPromise(
      ingestionContainerProps.pipe(
        Effect.provideService(Stage, "production"),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              INGESTION_CONTAINER_SECRET: "test-ingestion-secret",
            }),
          ),
        ),
      ),
    );

    const expectedRepoRoot = resolve(import.meta.dirname, "../../../../../..");

    expect(props.constraints).toEqual({
      regions: ["ENAM", "WNAM"],
      jurisdiction: "us",
    });

    expect(props.instanceType).toBe("basic");
    expect(props.maxInstances).toBe(7);
    expect(props.ports).toEqual([{ name: "http", port: 8080 }]);
    expect(props.publish).toEqual({ repository: "junkyard-index-ingestion" });
    expect(props.context).toBe(expectedRepoRoot);
    expect(props.dockerfile).toBe(
      resolve(expectedRepoRoot, "scripts/ingestion-container/Dockerfile"),
    );
    expect(props.env.PORT).toBe("8080");
    expect(props.env.SKIP_ENV_VALIDATION).toBe("1");
    expect(props.env.CONTAINER_IDLE_SHUTDOWN_MS).toBe("60000");
    expect(props.env.NEXT_PUBLIC_APP_URL).toBe("https://junkyardindex.com");
    expect(Redacted.value(props.env.INGESTION_CONTAINER_SECRET)).toBe("test-ingestion-secret");
    expect(props.env.INGESTION_RECORDINGS_URL).toBe(
      "https://junkyard-index-daily-ingestion.augusdogus.workers.dev",
    );

    // Credentials for the retired stores never reach the container.
    const propsWithLegacyEnv = await Effect.runPromise(
      ingestionContainerProps.pipe(
        Effect.provideService(Stage, "production"),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              INGESTION_CONTAINER_SECRET: "test-ingestion-secret",
              TURSO_DATABASE_URL: "libsql://legacy.turso.io",
              TURSO_AUTH_TOKEN: "legacy-token",
              UPSTASH_REDIS_REST_URL: "https://legacy.upstash.io",
              UPSTASH_REDIS_REST_TOKEN: "legacy-upstash",
              BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_legacy",
            }),
          ),
        ),
      ),
    );

    expect("TURSO_DATABASE_URL" in propsWithLegacyEnv.env).toBe(false);
    expect("TURSO_AUTH_TOKEN" in propsWithLegacyEnv.env).toBe(false);
    expect("UPSTASH_REDIS_REST_URL" in propsWithLegacyEnv.env).toBe(false);
    expect("UPSTASH_REDIS_REST_TOKEN" in propsWithLegacyEnv.env).toBe(false);
    expect("BLOB_READ_WRITE_TOKEN" in propsWithLegacyEnv.env).toBe(false);
  });

  it("serializes constraints.regions and constraints.jurisdiction verbatim on create and update", async () => {
    const captured: CapturedRequest[] = [];
    const layer = makeProviderTestLayer(makeFakeCloudflareHttpClient(captured, null));

    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Cloudflare.Containers.ContainerPlatform.Provider;

        return yield* provider.reconcile({
          id: "IngestionContainer",
          fqn: "IngestionContainer",
          instanceId: "test-instance-id",
          olds: undefined,
          news: {
            name: "junkyard-index-ingestion-test",
            image: TEST_PREPUSHED_IMAGE,
            instanceType: "basic",
            maxInstances: 6,
            constraints: {
              regions: ["ENAM", "WNAM"],
              jurisdiction: "us",
            },
            ports: [{ name: "http", port: 8080 }],
            env: { PORT: "8080" },
          },
          bindings: [],
          output: undefined,
          session: noopSession,
        });
      }).pipe(Effect.provide(layer)),
    );

    const createCall = captured.find((req) => req.method === "POST");

    expect(createCall).toBeDefined();
    expect(createCall?.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/containers/applications`,
    );

    const createPayload = decodeWireBody(createCall?.body ?? "{}");

    expect(createPayload.scheduling_policy).toBe("default");
    expect(createPayload.instances).toBe(0);
    expect(createPayload.max_instances).toBe(6);
    expect(createPayload.configuration.instance_type).toBe("basic");
    expect(createPayload.constraints).toEqual({
      regions: ["ENAM", "WNAM"],
      jurisdiction: "us",
    });

    expect(created.constraints).toEqual({
      regions: ["ENAM", "WNAM"],
      jurisdiction: "us",
    });

    const updateCaptured: CapturedRequest[] = [];

    const updateLayer = makeProviderTestLayer(
      makeFakeCloudflareHttpClient(updateCaptured, {
        id: "app-existing-80",
        name: "junkyard-index-ingestion-test",
        version: 80,
        constraints: {},
        configuration: createPayload.configuration,
        maxInstances: 6,
      }),
    );

    const updated = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Cloudflare.Containers.ContainerPlatform.Provider;

        const priorHash =
          created.hash?.digest === undefined
            ? {
                image: created.hash?.image ?? "",
                configuration: "prior-config-hash-with-empty-constraints",
              }
            : {
                image: created.hash.image,
                digest: created.hash.digest,
                configuration: "prior-config-hash-with-empty-constraints",
              };

        return yield* provider.reconcile({
          id: "IngestionContainer",
          fqn: "IngestionContainer",
          instanceId: "test-instance-id",
          olds: undefined,
          news: {
            name: "junkyard-index-ingestion-test",
            image: TEST_PREPUSHED_IMAGE,
            instanceType: "basic",
            maxInstances: 6,
            constraints: {
              regions: ["ENAM", "WNAM"],
              jurisdiction: "us",
              tier: 1,
            },
            ports: [{ name: "http", port: 8080 }],
            env: { PORT: "8080" },
          },
          bindings: [],
          output: {
            ...created,
            applicationId: "app-existing-80",
            version: 80,
            constraints: {},
            hash: priorHash,
          },
          session: noopSession,
        });
      }).pipe(Effect.provide(updateLayer)),
    );

    const patchCall = updateCaptured.find((req) => req.method === "PATCH");
    const rolloutCall = updateCaptured.find((req) => req.pathname.endsWith("/rollouts"));

    expect(patchCall).toBeDefined();
    expect(patchCall?.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/containers/applications/app-existing-80`,
    );

    const patchPayload = decodeWireBody(patchCall?.body ?? "{}");

    expect(patchPayload.constraints).toEqual({
      regions: ["ENAM", "WNAM"],
      jurisdiction: "us",
      tier: 1,
    });

    expect(updated.constraints).toEqual({
      regions: ["ENAM", "WNAM"],
      jurisdiction: "us",
      tier: 1,
    });

    // Updating constraints alone updates the application definition via PATCH;
    // existing configuration is unchanged, so Alchemy does not create a rollout.
    expect(rolloutCall).toBeUndefined();
  });
});

interface RecordedContainerCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly body: string;
}

interface FakeContainerPort {
  readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

interface FakeRuntimeContainer {
  readonly running: boolean;
  readonly start: () => void;
  readonly monitor: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  readonly signal: () => void;
  readonly getTcpPort: () => FakeContainerPort;
  readonly setInactivityTimeout: (durationMs: number | bigint) => Promise<void>;
}

const emptyCloudflareProviders = Layer.effect(Cloudflare.Providers, Provider.collection([]));

function makeFakeRuntimeContainer(calls: RecordedContainerCall[]) {
  let running = true;
  let destroyCount = 0;
  const inactivityTimeouts: Array<number | bigint> = [];

  const container: FakeRuntimeContainer = {
    get running() {
      return running;
    },
    start() {
      running = true;
    },
    monitor() {
      return new Promise<void>(() => {});
    },
    async destroy() {
      destroyCount += 1;
      running = false;
    },
    signal() {},
    getTcpPort() {
      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const parsedUrl = new URL(request.url);

          if (request.method === "GET" && parsedUrl.pathname === "/") {
            return new Response("ok", { status: 200 });
          }

          const body = await request.text();

          calls.push({
            url: parsedUrl.pathname,
            method: request.method,
            authorization: request.headers.get("authorization"),
            body,
          });

          return new Response(JSON.stringify({ ok: true, path: parsedUrl.pathname }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      };
    },
    async setInactivityTimeout(durationMs: number | bigint) {
      inactivityTimeouts.push(durationMs);
    },
  };

  return {
    container,
    get destroyCount() {
      return destroyCount;
    },
    inactivityTimeouts,
  };
}

class RuntimeContainerTestWorker extends Cloudflare.Worker<RuntimeContainerTestWorker, {}>()(
  "RuntimeContainerTestWorker",
) {}

const RuntimeContainerTestWorkerLive = RuntimeContainerTestWorker.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    yield* IngestionContainerRunner;
    yield* AutonomousContainerBasic;

    return {};
  }),
);

async function instantiateDoWithoutStage(
  className: "IngestionContainerRunner" | "AutonomousContainerBasic",
  container: FakeRuntimeContainer,
) {
  const previousRuntimeFlag = globalThis.__ALCHEMY_RUNTIME__;
  globalThis.__ALCHEMY_RUNTIME__ = true;

  try {
    // Mirrors Alchemy WorkerBridge + DurableObjectBridge in workerd:
    // Stack is provided with the deployed stage, ALCHEMY_PHASE is "runtime",
    // and Stage is intentionally ABSENT from the Effect context.
    const runtimeIsolateLayer = Layer.mergeAll(
      emptyCloudflareProviders,
      Layer.succeed(Stack, {
        name: "junkyard-index-ingestion",
        stage: "production",
        resources: {},
        bindings: {},
        actions: {},
      }),
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" })),
      Layer.succeed(Cloudflare.WorkerEnvironment, {
        IngestionContainerRunner: { getByName: () => ({}) },
        AutonomousContainerBasic: { getByName: () => ({}) },
      }),
    );

    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const builtContext = yield* Layer.build(
            RuntimeContainerTestWorkerLive.pipe(Layer.provideMerge(runtimeIsolateLayer)),
          );

          const worker = yield* RuntimeContainerTestWorker.pipe(
            Effect.provideContext(builtContext),
          );

          const exported = worker.Props.exports?.[className];

          if (exported === undefined || exported.kind !== "durableObject") {
            throw new Error(`Expected DurableObject export for ${className}`);
          }

          const doContext = Layer.succeedContext(
            Context.makeUnsafe<Cloudflare.DurableObjectState>(
              new Map([[Cloudflare.DurableObjectState.key, { container }]]),
            ),
          ).pipe(
            Layer.provideMerge(Layer.succeedContext(exported.services)),
            Layer.provideMerge(Layer.succeedContext(builtContext)),
          );

          const instanceEffect = yield* exported.constructor.pipe(Effect.provide(doContext));

          const instance = yield* instanceEffect.pipe(
            Effect.provide(RuntimeContext.phantom.pipe(Layer.provideMerge(doContext))),
          );

          return new Map(Object.entries(instance));
        }),
      ),
    );
  } finally {
    globalThis.__ALCHEMY_RUNTIME__ = previousRuntimeFlag;
  }
}

function invokeMethod<T>(
  methods: ReadonlyMap<string, unknown>,
  name: string,
  ...args: readonly unknown[]
): Effect.Effect<T, never, RuntimeContext> {
  const method = methods.get(name);

  if (!Predicate.isFunction(method)) {
    throw new Error(`Expected method "${name}" on Durable Object instance`);
  }

  return method(...args);
}

describe("Container Durable Object runtime without Stage service", () => {
  it("IngestionContainerRunner.runChunk and stop succeed at DO runtime without Stage", async () => {
    const calls: RecordedContainerCall[] = [];
    const fake = makeFakeRuntimeContainer(calls);

    const runner = await instantiateDoWithoutStage("IngestionContainerRunner", fake.container);
    const chunkBody = JSON.stringify({ source: "row52", day: "2026-12-29" });

    const chunkResult = await Effect.runPromise(
      invokeMethod<{ readonly status: number; readonly text: string }>(
        runner,
        "runChunk",
        chunkBody,
        "Bearer test-secret",
      ).pipe(Effect.provide(RuntimeContext.phantom)),
    );

    expect(chunkResult.status).toBe(200);
    expect(calls).toEqual([
      {
        url: "/crawl/chunk",
        method: "POST",
        authorization: "Bearer test-secret",
        body: chunkBody,
      },
    ]);

    const stopResult = await Effect.runPromise(
      invokeMethod<{ readonly stopped: boolean; readonly reason: string }>(runner, "stop").pipe(
        Effect.provide(RuntimeContext.phantom),
      ),
    );

    expect(stopResult.stopped).toBe(true);
    expect(fake.destroyCount).toBe(1);
  });

  it("AutonomousContainerBasic.startRun and checkpointAndStop succeed at DO runtime without Stage", async () => {
    const calls: RecordedContainerCall[] = [];
    const fake = makeFakeRuntimeContainer(calls);

    const runner = await instantiateDoWithoutStage("AutonomousContainerBasic", fake.container);
    const startBody = JSON.stringify({ source: "urgiis", day: "2026-12-29" });

    const startResult = await Effect.runPromise(
      invokeMethod<{ readonly status: number; readonly text: string }>(
        runner,
        "startRun",
        startBody,
        "Bearer auto-secret",
      ).pipe(Effect.provide(RuntimeContext.phantom)),
    );

    expect(startResult.status).toBe(200);
    expect(fake.inactivityTimeouts).toContain(AUTONOMOUS_CONTAINER_INACTIVITY_TIMEOUT_MS);

    const stopResult = await Effect.runPromise(
      invokeMethod<{ readonly status: number; readonly text: string }>(
        runner,
        "checkpointAndStop",
        "Bearer auto-secret",
      ).pipe(Effect.provide(RuntimeContext.phantom)),
    );

    expect(stopResult.status).toBe(200);
    expect(calls).toEqual([
      {
        url: "/run/start",
        method: "POST",
        authorization: "Bearer auto-secret",
        body: startBody,
      },
      {
        url: "/run/checkpoint-and-stop",
        method: "POST",
        authorization: "Bearer auto-secret",
        body: "{}",
      },
    ]);
  });

  it("preserves deploy-time stage-isolated props for IngestionContainer and IngestionContainerBasic", async () => {
    const previousRuntimeFlag = globalThis.__ALCHEMY_RUNTIME__;
    globalThis.__ALCHEMY_RUNTIME__ = false;

    try {
      for (const [stage, expectedRepo] of [
        ["production", "junkyard-index-ingestion"],
        ["pr-1282", "junkyard-index-ingestion-pr-1282"],
      ] as const) {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const legacy = yield* IngestionContainer.Application;
            const basic = yield* IngestionContainerBasic.Application;

            return {
              legacyProps: legacy.Props,
              basicProps: basic.Props,
            };
          }).pipe(
            Effect.provide(emptyCloudflareProviders),
            Effect.provideService(Stack, {
              name: "junkyard-index-ingestion",
              stage,
              resources: {},
              bindings: {},
              actions: {},
            }),
            Effect.provideService(Stage, stage),
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  INGESTION_CONTAINER_SECRET: "deploy-secret",
                }),
              ),
            ),
          ),
        );

        expect(result.legacyProps.maxInstances).toBe(7);
        expect(result.legacyProps.publish).toEqual({ repository: expectedRepo });
        expect(result.basicProps.maxInstances).toBe(120);
        expect(result.basicProps.publish).toEqual({ repository: expectedRepo });
      }
    } finally {
      globalThis.__ALCHEMY_RUNTIME__ = previousRuntimeFlag;
    }
  });
});
