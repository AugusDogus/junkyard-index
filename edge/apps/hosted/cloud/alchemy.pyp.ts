import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";
import NativeReceiptsLive, { NativeReceipts } from "./src/native-receipts-worker.ts";
import PypReplayLive, { PypReplayWorker } from "./src/pyp-replay-worker.ts";

export default Alchemy.Stack(
  "junkyard-index-pyp",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if ((yield* Stage) !== "parallel") return yield* Effect.die("Use the parallel PYP stage.");
    const receiver = yield* NativeReceipts;
    yield* PypReplayWorker;

    return { nativeReceiptsUrl: receiver.url };
  }).pipe(Effect.provide(Layer.mergeAll(NativeReceiptsLive, PypReplayLive))),
);
