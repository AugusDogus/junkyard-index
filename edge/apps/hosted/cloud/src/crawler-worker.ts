import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { BristolCrawl } from "./infrastructure/bristol-workflow.ts";
import { BristolDaily } from "./infrastructure/bristol-daily.ts";
import { PypDaily } from "./infrastructure/pyp-workflow.ts";
import { registerPullapartSchedule } from "./infrastructure/pullapart-scheduler.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class Crawler extends Cloudflare.Worker<Crawler, {}>()("Crawler") {}

export default Crawler.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      env: {
        PULLAPART_LIVE_ENABLED: String(
          yield* Config.Boolean("PULLAPART_LIVE_ENABLED").pipe(Config.withDefault(false)),
        ),
      },
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* BristolCrawl;
    yield* BristolDaily;
    yield* PypDaily;
    yield* registerPullapartSchedule;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
