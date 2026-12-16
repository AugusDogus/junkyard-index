import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";
import { stackState } from "./alchemy.state.ts";

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Command.providers()),
    state: stackState,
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
