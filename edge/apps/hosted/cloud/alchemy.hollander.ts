import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import HollanderWorker, { HollanderParser } from "./src/hollander-worker.ts";

export const hollanderYardsWorker = Effect.gen(function* () {
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

  if (accountId !== "2eb48085dd191ee2016d4a0d28498a68")
    return yield* Effect.die(
      new Error("Unexpected Cloudflare account for the Hollander daily stage."),
    );
  const worker = yield* HollanderParser;

  return { workerName: worker.workerName };
}).pipe(Effect.provide(HollanderWorker));
