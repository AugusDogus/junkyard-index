import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import DailyIngestionLive, { DailyIngestion } from "./src/ingestion-worker.ts";

export default Alchemy.Stack(
  "junkyard-index-ingestion",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel ingestion stage.");

    yield* DailyIngestion;

    return {};
  }).pipe(Effect.provide(DailyIngestionLive)),
);
