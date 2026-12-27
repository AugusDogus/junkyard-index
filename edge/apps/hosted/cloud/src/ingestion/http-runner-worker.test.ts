import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import { AlchemyContext, InstanceId, RuntimeContext, Stack, Stage } from "alchemy";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import * as Cloudflare from "alchemy/Cloudflare";
import { ConfigProvider, Context, Effect, Layer, Match, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  bindHttpRunnerRecordingsBucket,
  buildHttpRunnerChunkRequest,
  DEFAULT_HTTP_RUNNER_PLACEMENT_REGION,
  ingestionHttpRunnerProps,
  RECORDINGS_BUCKET_BINDING_NAME,
} from "./http-runner-worker.ts";
import { bindDailyIngestionHttpRunner } from "../ingestion-worker.ts";

const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

const WireWorkerMetadata = Schema.Struct({
  main_module: Schema.String,
  compatibility_date: Schema.optional(Schema.String),
  compatibility_flags: Schema.optional(Schema.Array(Schema.String)),
  limits: Schema.optional(
    Schema.Struct({
      cpu_ms: Schema.optional(Schema.Number),
    }),
  ),
  placement: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.String),
      region: Schema.optional(Schema.String),
    }),
  ),
});

const decodeWireMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(WireWorkerMetadata));

interface CapturedWorkerRequest {
  readonly method: string;
  readonly pathname: string;
  readonly metadataJson: string | null;
}

function makeFakeCloudflareWorkerHttpClient(captured: CapturedWorkerRequest[]) {
  let uploadedMetadata: typeof WireWorkerMetadata.Type | null = null;

  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const metadataJson = yield* Match.value(request.body).pipe(
          Match.tag("FormData", (form) =>
            Effect.promise(async () => {
              const entry = form.formData.get("metadata");

              if (entry === null) return null;

              return entry instanceof Blob ? await entry.text() : entry;
            }),
          ),
          Match.orElse(() => Effect.succeed(null)),
        );

        captured.push({
          method: request.method,
          pathname: url.pathname,
          metadataJson,
        });

        const scriptPath = `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/junkyard-index-ingestion-http-runner`;

        if (request.method === "GET" && url.pathname === `${scriptPath}/settings`) {
          if (uploadedMetadata === null) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  success: false,
                  errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
                  messages: [],
                  result: null,
                }),
                { status: 404, headers: { "content-type": "application/json" } },
              ),
            );
          }

          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: {
                  compatibility_date: uploadedMetadata.compatibility_date,
                  compatibility_flags: uploadedMetadata.compatibility_flags,
                  limits: uploadedMetadata.limits,
                  placement: uploadedMetadata.placement,
                  tags: [],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (request.method === "GET" && url.pathname === `${scriptPath}/subdomain`) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: { enabled: false, previews_enabled: false },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (request.method === "PUT" && url.pathname === scriptPath) {
          uploadedMetadata = decodeWireMetadata(metadataJson ?? "{}");

          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: {
                  id: "junkyard-index-ingestion-http-runner",
                  tag: "tag-http-runner-1",
                  etag: "etag-http-runner-1",
                  compatibility_date: uploadedMetadata.compatibility_date,
                  compatibility_flags: uploadedMetadata.compatibility_flags,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (request.method === "POST" && url.pathname === `${scriptPath}/subdomain`) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: { enabled: false, previews_enabled: false },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        if (
          request.method === "GET" &&
          url.pathname === `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/subdomain`
        ) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                success: true,
                errors: [],
                messages: [],
                result: { subdomain: "junkyard-test" },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }

        return HttpClientResponse.fromWeb(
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
        );
      }),
    ),
  );
}

function makeWorkerProviderTestLayer(httpClientLayer: Layer.Layer<HttpClient.HttpClient>) {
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
    Layer.succeed(Artifacts, makeScopedArtifacts(createArtifactStore(), "IngestionHttpRunner")),
  );

  return Cloudflare.Workers.LiveWorkerProvider().pipe(Layer.provideMerge(baseServices));
}

const noopSession = {
  note: () => Effect.void,
  emit: () => Effect.void,
  done: () => Effect.void,
};

describe("IngestionHttpRunner US placement and HTTP Service Binding", () => {
  it("pins IngestionHttpRunner to aws:us-east-1 by default and honors CLOUD_PLACEMENT_REGION", async () => {
    const defaultProps = await Effect.runPromise(
      ingestionHttpRunnerProps.pipe(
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

    expect(defaultProps.name).toBe("junkyard-index-ingestion-http-runner");
    expect(defaultProps.bundle).toBe(false);
    expect(defaultProps.workersDev).toBe(false);
    expect(defaultProps.limits).toEqual({ cpuMs: 300_000 });
    expect(defaultProps.compatibility).toEqual({
      date: "2026-09-08",
      flags: ["nodejs_compat", "global_fetch_strictly_public"],
    });
    expect(defaultProps.placement).toEqual({
      region: DEFAULT_HTTP_RUNNER_PLACEMENT_REGION,
    });
    expect(defaultProps.placement).toEqual({ region: "aws:us-east-1" });
    expect(defaultProps.env.SKIP_ENV_VALIDATION).toBe("1");
    expect(Redacted.value(defaultProps.env.INGESTION_CONTAINER_SECRET)).toBe(
      "test-ingestion-secret",
    );

    const overrideProps = await Effect.runPromise(
      ingestionHttpRunnerProps.pipe(
        Effect.provideService(Stage, "production"),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              INGESTION_CONTAINER_SECRET: "test-ingestion-secret",
              CLOUD_PLACEMENT_REGION: "aws:us-west-2",
            }),
          ),
        ),
      ),
    );

    expect(overrideProps.placement).toEqual({ region: "aws:us-west-2" });

    // Stage 2b: HTTP runner never forwards Turso, Upstash, or Vercel Blob credentials.
    const propsWithLegacyEnv = await Effect.runPromise(
      ingestionHttpRunnerProps.pipe(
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

  it("serializes placement.region verbatim in Alchemy LiveWorkerProvider upload metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "http-runner-placement-"));
    const mainFile = join(dir, "ingestion-http-runner.js");

    writeFileSync(
      mainFile,
      "export default { async fetch() { return new Response('ok', { status: 200 }); } };\n",
      "utf8",
    );

    try {
      const captured: CapturedWorkerRequest[] = [];
      const layer = makeWorkerProviderTestLayer(makeFakeCloudflareWorkerHttpClient(captured));

      await Effect.runPromise(
        Effect.gen(function* () {
          const provider = yield* Cloudflare.Worker.Provider;

          return yield* provider.reconcile({
            id: "IngestionHttpRunner",
            fqn: "IngestionHttpRunner",
            instanceId: "test-instance-id",
            olds: undefined,
            news: {
              name: "junkyard-index-ingestion-http-runner",
              main: mainFile,
              bundle: false,
              workersDev: false,
              compatibility: {
                date: "2026-09-08",
                flags: ["nodejs_compat", "global_fetch_strictly_public"],
              },
              limits: { cpuMs: 300_000 },
              placement: { region: "aws:us-east-1" },
            },
            bindings: [],
            output: undefined,
            session: noopSession,
          });
        }).pipe(Effect.provide(layer), Effect.scoped),
      );

      const putCall = captured.find(
        (req) =>
          req.method === "PUT" &&
          req.pathname ===
            `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/junkyard-index-ingestion-http-runner`,
      );

      expect(putCall).toBeDefined();
      expect(putCall?.metadataJson).not.toBeNull();

      const metadata = decodeWireMetadata(putCall?.metadataJson ?? "{}");

      expect(metadata.main_module).toBe("ingestion-http-runner.js");
      expect(metadata.compatibility_date).toBe("2026-09-08");
      expect(metadata.compatibility_flags).toContain("nodejs_compat");
      expect(metadata.compatibility_flags).toContain("global_fetch_strictly_public");
      expect(metadata.limits).toEqual({ cpu_ms: 300_000 });
      expect(metadata.placement).toEqual({ region: "aws:us-east-1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds IngestionHttpRunner as a Cloudflare service binding and invokes its default fetch() handler", async () => {
    interface ServiceBindingEntry {
      readonly type: string;
      readonly name: string;
      readonly service: unknown;
    }

    interface RecordedHostBinding {
      readonly bindings: ReadonlyArray<ServiceBindingEntry>;
    }

    const recordedHostBindings: RecordedHostBinding[] = [];

    interface HostWorkerService {
      readonly Type: "Cloudflare.Worker";
      readonly LogicalId: "DailyIngestion";
      readonly bind: () => (binding: RecordedHostBinding) => Effect.Effect<void>;
    }

    const HostWorkerSelf = Context.Service<HostWorkerService, HostWorkerService>("Alchemy::Self");

    const hostWorker = {
      Type: "Cloudflare.Worker" as const,
      LogicalId: "DailyIngestion" as const,
      bind: () => (binding: RecordedHostBinding) =>
        Effect.sync(() => {
          recordedHostBindings.push(binding);
        }),
    };

    const testStack = {
      name: "junkyard-index",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    };

    const previousRuntimeFlag = globalThis.__ALCHEMY_RUNTIME__;

    try {
      globalThis.__ALCHEMY_RUNTIME__ = false;

      await Effect.runPromise(
        Effect.gen(function* () {
          const targetWorker = yield* Cloudflare.Worker.ref("IngestionHttpRunner");

          yield* Cloudflare.Workers.Fetch(targetWorker);
        }).pipe(
          Effect.provide(Cloudflare.Workers.FetchBinding),
          Effect.provideService(Cloudflare.Workers.WorkerEnvironment, {}),
          Effect.provideService(HostWorkerSelf, hostWorker),
          Effect.provideService(Stack, testStack),
          Effect.provideService(Stage, "test"),
        ),
      );

      expect(recordedHostBindings).toHaveLength(1);
      expect(recordedHostBindings[0]?.bindings).toHaveLength(1);
      expect(recordedHostBindings[0]?.bindings[0]?.type).toBe("service");
      expect(recordedHostBindings[0]?.bindings[0]?.name).toBe("IngestionHttpRunner");
      expect(recordedHostBindings[0]?.bindings[0]?.service).toBeDefined();

      const fetchCalls: Array<{
        readonly input: string;
        readonly method: string | undefined;
        readonly headers: Record<string, string>;
        readonly body: string;
      }> = [];

      let nextStatus = 200;
      let nextBody = JSON.stringify({ status: "complete", vehicles: [] });

      const fakeFetcher = {
        fetch: async (input: string | URL | Request, init?: RequestInit) => {
          const bodyText = await new Response(init?.body ?? null).text();
          const headersObj: Record<string, string> = {};

          new Headers(init?.headers).forEach((value, key) => {
            headersObj[key.toLowerCase()] = value;
          });

          fetchCalls.push({
            input: String(input),
            method: init?.method,
            headers: headersObj,
            body: bodyText,
          });

          return new Response(nextBody, {
            status: nextStatus,
            headers: {
              "content-type": "application/json",
              "cf-placement": "remote-IAD",
            },
          });
        },
      };

      globalThis.__ALCHEMY_RUNTIME__ = true;

      const fetchHttpRunner = await Effect.runPromise(
        Effect.gen(function* () {
          const targetWorker = yield* Cloudflare.Worker.ref("IngestionHttpRunner");

          return yield* Cloudflare.Workers.Fetch(targetWorker);
        }).pipe(
          Effect.provide(Cloudflare.Workers.FetchBinding),
          Effect.provideService(Cloudflare.Workers.WorkerEnvironment, {
            IngestionHttpRunner: fakeFetcher,
          }),
          Effect.provideService(Stack, testStack),
          Effect.provideService(Stage, "test"),
        ),
      );

      const chunkPayload = JSON.stringify({
        source: "ewepullet",
        day: "2026-12-25",
        runId: "cf-ewepullet-2026-12-25-test",
      });

      const okResult = await Effect.runPromise(
        Effect.gen(function* () {
          const response = yield* fetchHttpRunner(
            buildHttpRunnerChunkRequest(chunkPayload, "Bearer test-secret"),
          ).pipe(Effect.provide(RuntimeContext.phantom));

          return {
            status: response.status,
            placement: response.headers["cf-placement"],
            text: yield* response.text,
          };
        }),
      );

      expect(okResult).toEqual({
        status: 200,
        placement: "remote-IAD",
        text: nextBody,
      });

      expect(fetchCalls).toEqual([
        {
          input: "http://ingestion-http-runner/crawl/chunk",
          method: "POST",
          headers: {
            "content-length": String(Buffer.byteLength(chunkPayload, "utf8")),
            "content-type": "application/json",
            authorization: "Bearer test-secret",
          },
          body: chunkPayload,
        },
      ]);

      nextStatus = 500;
      nextBody = JSON.stringify({ error: "transient upstream failure" });

      const errResult = await Effect.runPromise(
        Effect.gen(function* () {
          const response = yield* fetchHttpRunner(
            buildHttpRunnerChunkRequest(chunkPayload, "Bearer test-secret"),
          ).pipe(Effect.provide(RuntimeContext.phantom));

          return {
            status: response.status,
            text: yield* response.text,
          };
        }),
      );

      expect(errResult).toEqual({
        status: 500,
        text: nextBody,
      });
    } finally {
      globalThis.__ALCHEMY_RUNTIME__ = previousRuntimeFlag;
    }
  });

  it("DailyIngestion invokes IngestionHttpRunner via HTTP fetch() and never RPC runChunk()", async () => {
    const testStack = {
      name: "junkyard-index",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    };

    const previousRuntimeFlag = globalThis.__ALCHEMY_RUNTIME__;
    let rpcCalls = 0;

    const fetchCalls: Array<{
      readonly url: string;
      readonly method: string | undefined;
      readonly authorization: string | null;
      readonly contentType: string | null;
      readonly body: string;
    }> = [];

    const stubBinding = {
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const body = await new Response(init?.body ?? null).text();

        fetchCalls.push({
          url: String(input),
          method: init?.method,
          authorization: headers.get("authorization"),
          contentType: headers.get("content-type"),
          body,
        });

        return new Response(JSON.stringify({ status: "complete", vehicles: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cf-placement": "remote-IAD",
            "x-ingestion-upstream-cf-ray": "a6f705c2f806a6be-IAD",
          },
        });
      },
      runChunk: () => {
        rpcCalls += 1;
        throw new Error(
          "DailyIngestion must invoke IngestionHttpRunner via HTTP fetch(), not RPC runChunk()",
        );
      },
    };

    try {
      globalThis.__ALCHEMY_RUNTIME__ = true;

      const callHttpWorker = await Effect.runPromise(
        bindDailyIngestionHttpRunner(Cloudflare.Worker.ref("IngestionHttpRunner")).pipe(
          Effect.provideService(Cloudflare.Workers.WorkerEnvironment, {
            IngestionHttpRunner: stubBinding,
          }),
          Effect.provideService(Stack, testStack),
          Effect.provideService(Stage, "test"),
        ),
      );

      const payload = JSON.stringify({
        source: "ewepullet",
        day: "2026-12-25",
        runId: "cf-ewepullet-2026-12-25-daily",
      });

      const result = await Effect.runPromise(callHttpWorker(payload, "Bearer daily-secret"));

      expect(rpcCalls).toBe(0);
      expect(fetchCalls).toEqual([
        {
          url: "http://ingestion-http-runner/crawl/chunk",
          method: "POST",
          authorization: "Bearer daily-secret",
          contentType: "application/json",
          body: payload,
        },
      ]);
      expect(result).toEqual({
        status: 200,
        text: JSON.stringify({ status: "complete", vehicles: [] }),
        runnerLabel: "HTTP worker",
        placement: "remote-IAD",
        cfRay: undefined,
        upstreamCfRay: "a6f705c2f806a6be-IAD",
      });
    } finally {
      globalThis.__ALCHEMY_RUNTIME__ = previousRuntimeFlag;
    }
  });

  it("binds HandoffSnapshots to IngestionHttpRunner as RECORDINGS_BUCKET", async () => {
    interface R2BindingEntry {
      readonly type: string;
      readonly name: string;
      readonly bucketName: Cloudflare.R2.Bucket["bucketName"];
    }

    const recordedBindings: Array<{ readonly bindings: ReadonlyArray<R2BindingEntry> }> = [];

    const hostWorker = {
      bind: (_sid: string, binding: { readonly bindings: ReadonlyArray<R2BindingEntry> }) =>
        Effect.sync(() => {
          recordedBindings.push(binding);
        }),
    };

    const testStack = {
      name: "junkyard-index",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    };

    const previousRuntimeFlag = globalThis.__ALCHEMY_RUNTIME__;

    try {
      globalThis.__ALCHEMY_RUNTIME__ = false;

      await Effect.runPromise(
        bindHttpRunnerRecordingsBucket(
          Cloudflare.R2.Bucket.ref("HandoffSnapshots"),
          Effect.succeed(hostWorker),
        ).pipe(Effect.provideService(Stack, testStack), Effect.provideService(Stage, "test")),
      );

      expect(recordedBindings).toHaveLength(1);
      expect(recordedBindings[0]?.bindings).toHaveLength(1);
      expect(recordedBindings[0]?.bindings[0]?.type).toBe("r2_bucket");
      expect(recordedBindings[0]?.bindings[0]?.name).toBe(RECORDINGS_BUCKET_BINDING_NAME);
      expect(recordedBindings[0]?.bindings[0]?.bucketName).toBeDefined();
    } finally {
      globalThis.__ALCHEMY_RUNTIME__ = previousRuntimeFlag;
    }
  });
});
