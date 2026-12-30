import { describe, expect, test } from "bun:test";
import { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect, Predicate, Redacted } from "effect";
import { dailyIngestionProps } from "../ingestion-worker.ts";
import { ingestionContainerProps } from "./container-do.ts";
import {
  HANDOFF_SNAPSHOTS_LIFECYCLE_RULES,
  handoffSnapshotsBucketProps,
} from "./handoff-bucket.ts";
import { ingestionHttpRunnerProps } from "./http-runner-worker.ts";
import {
  assertPhotoStoreConfigured,
  assertPreviewSafeEnv,
  parseIngestionStage,
} from "./stage-isolation.ts";

const RETIRED_LEGACY_SECRETS = {
  TURSO_DATABASE_URL: "libsql://legacy.turso.io",
  TURSO_AUTH_TOKEN: "legacy-turso-token",
  UPSTASH_REDIS_REST_URL: "https://legacy.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "legacy-upstash-token",
  BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_prod",
} as const;

const RETIRED_LEGACY_SECRET_KEYS = Object.keys(RETIRED_LEGACY_SECRETS);

const PROD_WORKER_URL = "https://junkyard-index-daily-ingestion.augusdogus.workers.dev";

const runWithStage = <A, E>(
  effect: Effect.Effect<A, E, Stage>,
  stage: string,
  env: Record<string, string>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(Stage, stage),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    ),
  );

const failWithStage = <A, E>(
  effect: Effect.Effect<A, E, Stage>,
  stage: string,
  env: Record<string, string>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(Stage, stage),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
      Effect.flip,
    ),
  );

describe("ingestion stage isolation", () => {
  test("production stage preserves exact unchanged worker, container, bucket, cron, and callback config", async () => {
    const stageConfig = await Effect.runPromise(parseIngestionStage("production"));

    expect(stageConfig).toEqual({
      kind: "production",
      stage: "production",
      dailyIngestionWorkerName: "junkyard-index-daily-ingestion",
      httpRunnerWorkerName: "junkyard-index-ingestion-http-runner",
      saveWorkerName: "junkyard-index-ingestion-save",
      containerRepository: "junkyard-index-ingestion",
      handoffBucketName: undefined,
      cronEnabled: true,
    });

    const bucketProps = handoffSnapshotsBucketProps(stageConfig);

    expect(bucketProps).toEqual({ lifecycleRules: HANDOFF_SNAPSHOTS_LIFECYCLE_RULES });
    expect("name" in bucketProps).toBe(false);
    expect("forceDestroy" in bucketProps).toBe(false);

    const prodEnv = {
      INGESTION_OPERATOR_KEY: "prod-operator-key",
      INGESTION_CONTAINER_SECRET: "prod-container-secret",
      PARALLEL_ORACLE_KEY: "prod-oracle-key",
      BETTERSTACK_PROVIDERS: '{"speedys":"123"}',
      JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/hook",
      JUNKYARD_OPS_WEBHOOK_SECRET: "ops-secret",
      ...RETIRED_LEGACY_SECRETS,
    };

    const dailyProps = await runWithStage(dailyIngestionProps, "production", prodEnv);

    expect(dailyProps.name).toBe("junkyard-index-daily-ingestion");
    expect("crons" in dailyProps).toBe(false);
    expect(dailyProps.compatibility.flags).toContain("global_fetch_strictly_public");
    expect(dailyProps.env.INGESTION_WORKER_URL).toBe(PROD_WORKER_URL);
    expect(dailyProps.env.NEXT_PUBLIC_APP_URL).toBe("https://junkyardindex.com");
    expect(dailyProps.env.DONOR_PHOTO_MIRROR_URL).toBe("https://junkyardindex.com");
    expect(Redacted.isRedacted(dailyProps.env.DONOR_PHOTO_MIRROR_TOKEN)).toBe(true);

    if (Redacted.isRedacted(dailyProps.env.DONOR_PHOTO_MIRROR_TOKEN)) {
      expect(Redacted.value(dailyProps.env.DONOR_PHOTO_MIRROR_TOKEN)).toBe("prod-oracle-key");
    }

    expect(dailyProps.env.BETTERSTACK_PROVIDERS).toBe('{"speedys":"123"}');
    expect(dailyProps.env.JUNKYARD_OPS_WEBHOOK_URL).toBe("https://ops.example.invalid/hook");

    const httpProps = await runWithStage(ingestionHttpRunnerProps, "production", prodEnv);

    expect(httpProps.name).toBe("junkyard-index-ingestion-http-runner");
    expect(httpProps.env.DONOR_PHOTO_MIRROR_URL).toBe("https://junkyardindex.com");
    expect(Redacted.isRedacted(httpProps.env.DONOR_PHOTO_MIRROR_TOKEN)).toBe(true);

    const containerProps = await runWithStage(ingestionContainerProps, "production", prodEnv);

    expect(containerProps.publish).toEqual({ repository: "junkyard-index-ingestion" });
    expect(containerProps.env.INGESTION_WORKER_URL).toBe(PROD_WORKER_URL);
    expect(containerProps.env.INGESTION_RECORDINGS_URL).toBe(PROD_WORKER_URL);
    expect(containerProps.env.DONOR_PHOTO_MIRROR_URL).toBe(
      "https://junkyard-index-rewrite-api-production-ogf6mfjcwijwgivh.augusdogus.workers.dev",
    );

    for (const key of RETIRED_LEGACY_SECRET_KEYS) {
      expect(key in dailyProps.env).toBe(false);
      expect(key in httpProps.env).toBe(false);
      expect(key in containerProps.env).toBe(false);
    }

    await Effect.runPromise(
      assertPreviewSafeEnv(stageConfig).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      ),
    );
  });

  test("only a preview may deploy without the photo store key", async () => {
    const check = async (stage: string, env: Record<string, string>) =>
      Effect.runPromise(
        Effect.flatMap(parseIngestionStage(stage), assertPhotoStoreConfigured).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        ),
      );

    await check("production", { PARALLEL_ORACLE_KEY: "key" });
    await check("pr-1282", {});
    await expect(check("production", {})).rejects.toThrow("without PARALLEL_ORACLE_KEY");
    await expect(check("production", { PARALLEL_ORACLE_KEY: "" })).rejects.toThrow();
  });

  test("pr-1282 stage isolates names, bucket, URLs, disables crons, and strips prod webhooks/photo mirror", async () => {
    const stageConfig = await Effect.runPromise(parseIngestionStage("pr-1282"));

    const expectedWorkerUrl =
      "https://junkyard-index-daily-ingestion-pr-1282.augusdogus.workers.dev";

    expect(stageConfig).toEqual({
      kind: "preview",
      stage: "pr-1282",
      dailyIngestionWorkerName: "junkyard-index-daily-ingestion-pr-1282",
      httpRunnerWorkerName: "junkyard-index-ingestion-http-runner-pr-1282",
      saveWorkerName: "junkyard-index-ingestion-save-pr-1282",
      containerRepository: "junkyard-index-ingestion-pr-1282",
      handoffBucketName: "junkyard-index-ingestion-handoff-pr-1282",
      cronEnabled: false,
    });

    expect(handoffSnapshotsBucketProps(stageConfig)).toEqual({
      name: "junkyard-index-ingestion-handoff-pr-1282",
      forceDestroy: true,
      lifecycleRules: HANDOFF_SNAPSHOTS_LIFECYCLE_RULES,
    });

    const previewEnv = {
      INGESTION_OPERATOR_KEY: "preview-operator-key",
      INGESTION_CONTAINER_SECRET: "preview-container-secret",
      PARALLEL_ORACLE_KEY: "preview-oracle-key",
      BETTERSTACK_PROVIDERS: '{"speedys":"123"}',
      BETTERSTACK_API_TOKEN: "bs-token",
      JUNKYARD_OPS_WEBHOOK_URL: "https://ops.example.invalid/hook",
      JUNKYARD_OPS_WEBHOOK_SECRET: "ops-secret",
      ...RETIRED_LEGACY_SECRETS,
    };

    const dailyProps = await runWithStage(dailyIngestionProps, "pr-1282", previewEnv);

    expect(dailyProps.name).toBe("junkyard-index-daily-ingestion-pr-1282");
    expect(dailyProps.crons).toEqual([]);
    expect(dailyProps.env.INGESTION_WORKER_URL).toBe(expectedWorkerUrl);
    expect("DONOR_PHOTO_MIRROR_URL" in dailyProps.env).toBe(false);
    expect("DONOR_PHOTO_MIRROR_TOKEN" in dailyProps.env).toBe(false);
    expect("BETTERSTACK_PROVIDERS" in dailyProps.env).toBe(false);
    expect("BETTERSTACK_API_TOKEN" in dailyProps.env).toBe(false);
    expect("JUNKYARD_OPS_WEBHOOK_URL" in dailyProps.env).toBe(false);
    expect("JUNKYARD_OPS_WEBHOOK_SECRET" in dailyProps.env).toBe(false);

    const httpProps = await runWithStage(ingestionHttpRunnerProps, "pr-1282", previewEnv);

    expect(httpProps.name).toBe("junkyard-index-ingestion-http-runner-pr-1282");
    expect("DONOR_PHOTO_MIRROR_URL" in httpProps.env).toBe(false);
    expect("DONOR_PHOTO_MIRROR_TOKEN" in httpProps.env).toBe(false);

    const containerProps = await runWithStage(ingestionContainerProps, "pr-1282", previewEnv);

    expect(containerProps.publish).toEqual({ repository: "junkyard-index-ingestion-pr-1282" });
    expect(containerProps.env.INGESTION_WORKER_URL).toBe(expectedWorkerUrl);
    expect(containerProps.env.INGESTION_RECORDINGS_URL).toBe(expectedWorkerUrl);
    expect("DONOR_PHOTO_MIRROR_URL" in containerProps.env).toBe(false);
    expect("DONOR_PHOTO_MIRROR_TOKEN" in containerProps.env).toBe(false);

    for (const key of RETIRED_LEGACY_SECRET_KEYS) {
      expect(key in dailyProps.env).toBe(false);
      expect(key in httpProps.env).toBe(false);
      expect(key in containerProps.env).toBe(false);
    }
  });

  test("pr-1282 enforces PLANETSCALE_BRANCH, refuses JUNKYARD_PRODUCTION_WRITES, and rejects prod worker URLs", async () => {
    const stageConfig = await Effect.runPromise(parseIngestionStage("pr-1282"));

    await Effect.runPromise(
      assertPreviewSafeEnv(stageConfig).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              PLANETSCALE_BRANCH: "pr-1282",
              INGESTION_WORKER_URL:
                "https://junkyard-index-daily-ingestion-pr-1282.augusdogus.workers.dev",
            }),
          ),
        ),
      ),
    );

    const expectRejection = async (
      env: Record<string, string>,
      expectedReason: string,
    ): Promise<void> => {
      const error = await Effect.runPromise(
        assertPreviewSafeEnv(stageConfig).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
          Effect.flip,
        ),
      );

      expect(error._tag).toBe("IngestionStageIsolationError");

      if (Predicate.isTagged("IngestionStageIsolationError")(error)) {
        expect(error.reason).toBe(expectedReason);
      }
    };

    await expectRejection({}, "mismatched_preview_branch");
    await expectRejection({ PLANETSCALE_BRANCH: "main" }, "mismatched_preview_branch");
    await expectRejection({ PLANETSCALE_BRANCH: "pr-999" }, "mismatched_preview_branch");
    await expectRejection(
      { PLANETSCALE_BRANCH: "pr-1282", JUNKYARD_PRODUCTION_WRITES: "true" },
      "production_writes_in_preview",
    );
    await expectRejection(
      { PLANETSCALE_BRANCH: "pr-1282", INGESTION_WORKER_URL: PROD_WORKER_URL },
      "invalid_preview_worker_url",
    );
    await expectRejection(
      { PLANETSCALE_BRANCH: "pr-1282", INGESTION_WORKER_URL: "https://junkyardindex.com" },
      "invalid_preview_worker_url",
    );
    await expectRejection(
      {
        PLANETSCALE_BRANCH: "pr-1282",
        INGESTION_WORKER_URL:
          "https://junkyard-index-daily-ingestion-pr-999.augusdogus.workers.dev",
      },
      "invalid_preview_worker_url",
    );
  });

  test("parallel stage stays stage-scoped and invalid stages are rejected", async () => {
    const parallel = await Effect.runPromise(parseIngestionStage("parallel"));

    expect(parallel.dailyIngestionWorkerName).toBe("junkyard-index-daily-ingestion-parallel");
    expect(parallel.httpRunnerWorkerName).toBe("junkyard-index-ingestion-http-runner-parallel");
    expect(parallel.containerRepository).toBe("junkyard-index-ingestion-parallel");
    expect(parallel.handoffBucketName).toBe("junkyard-index-ingestion-handoff-parallel");
    expect(parallel.cronEnabled).toBe(true);

    for (const invalid of ["", "staging", "preview", "prod", "pr-", "pr-abc", "PR-1282"]) {
      const err = await Effect.runPromise(parseIngestionStage(invalid).pipe(Effect.flip));

      expect(err._tag).toBe("IngestionStageIsolationError");
      expect(err.reason).toBe("invalid_stage");

      const dailyErr = await failWithStage(dailyIngestionProps, invalid, {});

      expect(dailyErr._tag).toBe("IngestionStageIsolationError");
    }
  });
});
