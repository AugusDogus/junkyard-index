import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { PullNSavePublisher } from "./src/pullnsave-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-pullnsave",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel Pull-N-Save stage.");
    yield* PullNSavePublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
