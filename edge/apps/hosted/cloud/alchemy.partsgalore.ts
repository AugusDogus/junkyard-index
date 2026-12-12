import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import PublisherLive, { PartsGalorePublisher } from "./src/partsgalore-publisher.ts";

export default Alchemy.Stack(
  "junkyard-index-partsgalore",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel PartsGalore stage.");
    yield* PartsGalorePublisher;

    return {};
  }).pipe(Effect.provide(PublisherLive)),
);
