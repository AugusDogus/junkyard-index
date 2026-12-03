import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { ArioOrdinaryPublisher } from "./src/ario-ordinary-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-ario-ordinary",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel AutoRecycler stage.");

    yield* ArioOrdinaryPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
