import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import { Layer } from "effect";
import { parallelSite } from "./alchemy.parallel.ts";

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Command.providers()),
    // The shared Cloudflare state Worker belongs to another project.
    state: Alchemy.localState(),
  },
  parallelSite,
);
