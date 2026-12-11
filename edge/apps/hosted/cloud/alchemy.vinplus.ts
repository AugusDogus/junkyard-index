import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { VinplusPublisher } from "./src/vinplus-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-vinplus",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel") return yield* Effect.die("Use the parallel VinPlus stage.");

    yield* VinplusPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
