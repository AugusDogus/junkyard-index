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
    const stage = yield* Stage;

    if (stage === "hollander-daily") {
      const { hollanderYardsWorker } = yield* Effect.promise(
        () => import("./alchemy.hollander.ts"),
      );

      return yield* hollanderYardsWorker;
    }

    if (stage === "stricker-canary") {
      const { strickerCanary } = yield* Effect.promise(() => import("./alchemy.stricker.ts"));

      return yield* strickerCanary;
    }

    const { parallelSite } = yield* Effect.promise(() => import("./alchemy.parallel.ts"));

    return yield* parallelSite;
  }),
);
