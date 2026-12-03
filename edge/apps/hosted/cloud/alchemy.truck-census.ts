import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { TruckCensusPublisher } from "./src/truck-census-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-truck-census",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel truck-census stage.");
    yield* TruckCensusPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
