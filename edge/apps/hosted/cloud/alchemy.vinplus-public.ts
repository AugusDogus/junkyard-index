import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { PublicVinplusPublisher } from "./src/vinplus-public-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-vinplus-public",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel public VinPlus stage.");
    yield* PublicVinplusPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
