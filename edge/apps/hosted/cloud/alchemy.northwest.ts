import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { NorthwestPublisher } from "./src/northwest-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-northwest",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel Northwest stage.");

    yield* NorthwestPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
