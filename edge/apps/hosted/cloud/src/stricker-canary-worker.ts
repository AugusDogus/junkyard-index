import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { StrickerCanaryRun } from "./infrastructure/stricker-canary.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class StrickerCanary extends Cloudflare.Worker<StrickerCanary, {}>()("StrickerCanary") {}

export default StrickerCanary.make(
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: [] },
    };
  }),
  Effect.gen(function* () {
    yield* StrickerCanaryRun;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
