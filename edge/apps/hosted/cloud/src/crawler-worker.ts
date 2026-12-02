import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { BristolCrawl } from "./infrastructure/bristol-workflow.ts";
import { BristolDaily } from "./infrastructure/bristol-daily.ts";
import { PypDaily } from "./infrastructure/pyp-workflow.ts";
import { ChesterfieldDaily } from "./infrastructure/chesterfield-daily.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class Crawler extends Cloudflare.Worker<Crawler, {}>()("Crawler") {}

export default Crawler.make(
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* BristolCrawl;
    yield* BristolDaily;
    yield* PypDaily;
    yield* ChesterfieldDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
