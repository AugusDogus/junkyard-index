import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { PrattPublisher } from "./src/pratt-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-pratt",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel") return yield* Effect.die("Use the parallel Pratt stage.");

    yield* PrattPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
