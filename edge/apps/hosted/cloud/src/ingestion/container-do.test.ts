import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import { AlchemyContext, InstanceId, Stack, Stage } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { DockerLive } from "alchemy/Docker";
import { ConfigProvider, Effect, Layer, Match, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ingestionContainerProps } from "./container-do.ts";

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
    expect(props.maxInstances).toBe(6);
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

    // Stage 2b: container props never forward Turso or Upstash credentials,
    // and optionally forward BLOB_READ_WRITE_TOKEN only as a one-run read-only
    // cutover fallback for existing Vercel Blob checkpoint states.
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
    expect("BLOB_READ_WRITE_TOKEN" in props.env).toBe(false);
    expect(
      propsWithLegacyEnv.env.BLOB_READ_WRITE_TOKEN !== undefined
        ? Redacted.value(propsWithLegacyEnv.env.BLOB_READ_WRITE_TOKEN)
        : undefined,
    ).toBe("vercel_blob_rw_legacy");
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
