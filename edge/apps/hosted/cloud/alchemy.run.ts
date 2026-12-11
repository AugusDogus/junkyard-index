import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Command.providers()),
    // The shared Cloudflare state Worker belongs to another project.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    if ((yield* Stage) === "hollander-daily") {
      const { hollanderYardsWorker } = yield* Effect.promise(
        () => import("./alchemy.hollander.ts"),
      );

      return yield* hollanderYardsWorker;
    }

    const { parallelSite } = yield* Effect.promise(() => import("./alchemy.parallel.ts"));

    return yield* parallelSite;
  }),
);
