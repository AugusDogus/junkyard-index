import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { CaltonPublisher } from "./src/calton-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-calton",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel") return yield* Effect.die("Use the parallel Calton stage.");

    yield* CaltonPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
