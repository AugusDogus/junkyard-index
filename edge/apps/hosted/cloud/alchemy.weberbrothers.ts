import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { WeberbrothersPublisher } from "./src/weberbrothers-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-weberbrothers",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel Weber Brothers stage.");
    yield* WeberbrothersPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
