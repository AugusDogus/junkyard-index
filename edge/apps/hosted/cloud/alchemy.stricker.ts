import * as Cloudflare from "alchemy/Cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Config, Effect } from "effect";
import { strickerWorkflowName } from "./src/stricker-canary-contract.ts";
import StrickerCanaryLive, { StrickerCanary } from "./src/stricker-canary-worker.ts";

export const strickerCanary = Effect.gen(function* () {
  const stateDirectory = yield* Config.NonEmptyString("STRICKER_ALCHEMY_DIR");

  if ((yield* AlchemyContext).dotAlchemy !== stateDirectory)
    return yield* Effect.die(new Error("Use the isolated Stricker release state directory."));

  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

  if (accountId !== "2eb48085dd191ee2016d4a0d28498a68")
    return yield* Effect.die(new Error("Unexpected Cloudflare account for the Stricker canary."));

  const canary = yield* StrickerCanary.pipe(Effect.provide(StrickerCanaryLive));

  return { strickerCanaryWorker: canary.workerName, strickerWorkflowName };
});
