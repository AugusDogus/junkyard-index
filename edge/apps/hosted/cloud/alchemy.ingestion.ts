import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Layer } from "effect";
import { databaseConnection } from "./alchemy.database.ts";
import { stackState } from "./alchemy.state.ts";
import DailyIngestionLive, { DailyIngestion } from "./src/ingestion-worker.ts";
import {
  IngestionHttpRunner,
  IngestionHttpRunnerLive,
} from "./src/ingestion/http-runner-worker.ts";
import CrawlSavesLive, { CrawlSaves } from "./src/ingestion/save-worker.ts";
import {
  assertPhotoStoreConfigured,
  assertPreviewSafeEnv,
  resolveIngestionStage,
} from "./src/ingestion/stage-isolation.ts";

export default Alchemy.Stack(
  "junkyard-index-ingestion",
  { providers: Cloudflare.providers(), state: stackState },
  Effect.gen(function* () {
    const stageConfig = yield* resolveIngestionStage.pipe(Effect.orDie);
    yield* assertPreviewSafeEnv(stageConfig).pipe(Effect.orDie);
    yield* assertPhotoStoreConfigured(stageConfig).pipe(Effect.orDie);

    yield* databaseConnection;
    yield* IngestionHttpRunner;
    yield* CrawlSaves;
    const dailyIngestion = yield* DailyIngestion;

    return { workerUrl: dailyIngestion.url };
  }).pipe(
    Effect.provide(Layer.mergeAll(DailyIngestionLive, IngestionHttpRunnerLive, CrawlSavesLive)),
  ),
);
