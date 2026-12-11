import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PypDaily } from "./infrastructure/pyp-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class PypReplayWorker extends Cloudflare.Worker<PypReplayWorker, {}>()("PypReplayWorker") {}

export default PypReplayWorker.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-pyp-replay",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("PYP_REPLAY", "pyp-replay-worker.js", [
        "pyp-replay-worker.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* PypDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
