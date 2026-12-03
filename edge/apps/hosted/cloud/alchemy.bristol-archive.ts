import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import BristolArchiveLive, { BristolArchive } from "./src/bristol-archive.ts";

export default Alchemy.Stack(
  "junkyard-index-bristol-archive",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const archive = yield* BristolArchive;

    return { bristolArchiveUrl: archive.url };
  }).pipe(Effect.provide(BristolArchiveLive)),
);
