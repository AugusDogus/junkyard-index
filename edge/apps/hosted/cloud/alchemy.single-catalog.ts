import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { SingleCatalogPublisher } from "./src/single-catalog-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-single-catalog",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel single-catalog stage.");

    yield* SingleCatalogPublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
