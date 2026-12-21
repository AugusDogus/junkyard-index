import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";
import { databaseConnection } from "./alchemy.database.ts";
import { stackState } from "./alchemy.state.ts";
import DailyIngestionLive, { DailyIngestion } from "./src/ingestion-worker.ts";
import {
  IngestionHttpRunner,
  IngestionHttpRunnerLive,
} from "./src/ingestion/http-runner-worker.ts";

export default Alchemy.Stack(
  "junkyard-index-ingestion",
  { providers: Cloudflare.providers(), state: stackState },
  Effect.gen(function* () {
    const stage = yield* Stage;

    if (stage !== "parallel" && stage !== "production")
      return yield* Effect.die("Use the parallel or production ingestion stage.");

    yield* databaseConnection;
    yield* IngestionHttpRunner;
    yield* DailyIngestion;

    return {};
  }).pipe(Effect.provide(Layer.mergeAll(DailyIngestionLive, IngestionHttpRunnerLive))),
);
