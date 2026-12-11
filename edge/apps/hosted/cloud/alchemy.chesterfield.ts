import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { ChesterfieldPublisher } from "./src/chesterfield-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-chesterfield",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel Chesterfield stage.");
    yield* ChesterfieldPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
