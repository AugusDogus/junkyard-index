import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { ArmyPublisher } from "./src/army-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-army",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel") return yield* Effect.die("Use the parallel Army stage.");
    yield* ArmyPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
