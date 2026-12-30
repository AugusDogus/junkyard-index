import { Stage } from "alchemy/Stage";
import { Config, Effect, Option, Schema } from "effect";

const DAILY_WORKER = "junkyard-index-daily-ingestion";
const HTTP_RUNNER = "junkyard-index-ingestion-http-runner";
const SAVE_WORKER = "junkyard-index-ingestion-save";
const CONTAINER_REPO = "junkyard-index-ingestion";

export interface IngestionStageConfig {
  readonly kind: "production" | "parallel" | "preview";
  readonly stage: string;
  readonly dailyIngestionWorkerName: string;
  readonly httpRunnerWorkerName: string;
  readonly saveWorkerName: string;
  readonly containerRepository: string;
  readonly handoffBucketName: string | undefined;
  readonly cronEnabled: boolean;
}

export class IngestionStageIsolationError extends Schema.TaggedError<IngestionStageIsolationError>()(
  "IngestionStageIsolationError",
  { stage: Schema.String, reason: Schema.String, message: Schema.String },
) {}

const failIsolation = (stage: string, reason: string, message: string) =>
  Effect.fail(new IngestionStageIsolationError({ stage, reason, message }));

export const isPreviewIngestionStage = (stage: string): boolean => /^pr-\d+$/u.test(stage);

export function parseIngestionStage(
  stage: string,
): Effect.Effect<IngestionStageConfig, IngestionStageIsolationError> {
  if (stage !== "production" && stage !== "parallel" && !isPreviewIngestionStage(stage)) {
    return failIsolation(
      stage,
      "invalid_stage",
      `Unsupported ingestion stage "${stage}". Use "production", "parallel", or "pr-<number>".`,
    );
  }

  const kind = stage === "production" || stage === "parallel" ? stage : "preview";
  const suffix = kind === "production" ? "" : `-${stage}`;

  return Effect.succeed({
    kind,
    stage,
    dailyIngestionWorkerName: `${DAILY_WORKER}${suffix}`,
    httpRunnerWorkerName: `${HTTP_RUNNER}${suffix}`,
    saveWorkerName: `${SAVE_WORKER}${suffix}`,
    containerRepository: `${CONTAINER_REPO}${suffix}`,
    handoffBucketName:
      kind === "production" ? undefined : `junkyard-index-ingestion-handoff-${stage}`,
    cronEnabled: kind !== "preview",
  });
}

export const resolveIngestionStage = Effect.flatMap(Stage, parseIngestionStage);

export const stageWorkerUrl = (stageConfig: IngestionStageConfig) =>
  Effect.gen(function* () {
    const configured = yield* Config.option(Config.NonEmptyString("INGESTION_WORKER_URL"));

    if (Option.isNone(configured)) {
      return `https://${stageConfig.dailyIngestionWorkerName}.augusdogus.workers.dev`;
    }

    const normalized = configured.value.trim().replace(/\/+$/u, "");

    if (stageConfig.kind !== "preview") return normalized;

    const host = URL.parse(normalized)?.hostname.toLowerCase() ?? "";

    if (
      host === "" ||
      host === "junkyardindex.com" ||
      host.endsWith(".junkyardindex.com") ||
      host.startsWith(`${DAILY_WORKER}.`) ||
      !normalized.toLowerCase().includes(stageConfig.stage.toLowerCase())
    ) {
      return yield* failIsolation(
        stageConfig.stage,
        "invalid_preview_worker_url",
        `Refusing INGESTION_WORKER_URL "${configured.value}" for preview stage "${stageConfig.stage}".`,
      );
    }

    return normalized;
  });

export const assertPreviewSafeEnv = (stageConfig: IngestionStageConfig) =>
  Effect.gen(function* () {
    if (stageConfig.kind !== "preview") return;

    if (Option.isSome(yield* Config.option(Config.NonEmptyString("JUNKYARD_PRODUCTION_WRITES")))) {
      return yield* failIsolation(
        stageConfig.stage,
        "production_writes_in_preview",
        `Refusing preview deploy "${stageConfig.stage}" with JUNKYARD_PRODUCTION_WRITES set.`,
      );
    }

    const branch = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("PLANETSCALE_BRANCH")),
    )?.trim();

    if (branch !== stageConfig.stage) {
      return yield* failIsolation(
        stageConfig.stage,
        "mismatched_preview_branch",
        `Preview stage "${stageConfig.stage}" requires PLANETSCALE_BRANCH="${stageConfig.stage}".`,
      );
    }

    yield* stageWorkerUrl(stageConfig);
  });

/** Utah Pic-A-Part and Chesterfield save photos through the API, which checks
 * this key. Only the deploy script may call this: the running Workers do not
 * have the key under this name. */
export const assertPhotoStoreConfigured = (stageConfig: IngestionStageConfig) =>
  Effect.gen(function* () {
    if (stageConfig.kind === "preview") return;

    if (Option.isNone(yield* Config.option(Config.NonEmptyString("PARALLEL_ORACLE_KEY")))) {
      return yield* failIsolation(
        stageConfig.stage,
        "photo_store_unconfigured",
        `Refusing to deploy "${stageConfig.stage}" without PARALLEL_ORACLE_KEY: the crawlers could not save donor photos. Nothing was deployed. Add the key to JUNKYARD_DEPLOY_ENV_JSON and deploy again.`,
      );
    }
  });
