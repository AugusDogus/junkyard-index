import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { ModelCensusPublisher } from "./src/model-census-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-model-census",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel model-census stage.");

    yield* ModelCensusPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
