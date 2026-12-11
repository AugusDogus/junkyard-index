import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import MirrorLive, { SourcePauseMirror } from "./src/source-pause-mirror.ts";

export default Alchemy.Stack(
  "junkyard-index-source-pause",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel")
      return yield* Effect.die("Use the parallel source pause stage.");

    yield* SourcePauseMirror;

    return {};
  }).pipe(Effect.provide(MirrorLive)),
);
