import * as Cloudflare from "alchemy/Cloudflare";
import {
  monitorMode,
  monitorModeName,
  monitorSchedule,
  scheduledRun,
} from "./provider-links/schedule.ts";
import { ProviderLinkDaily } from "./infrastructure/provider-link-workflow.ts";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { BristolCrawl } from "./infrastructure/bristol-workflow.ts";
import { BristolDaily } from "./infrastructure/bristol-daily.ts";
import { PypDaily } from "./infrastructure/pyp-workflow.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class Crawler extends Cloudflare.Worker<Crawler, {}>()("Crawler") {}

export default Crawler.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      env: { [monitorModeName]: yield* monitorMode.pipe(Effect.orDie) },
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* BristolCrawl;
    yield* BristolDaily;
    yield* PypDaily;
    const monitor = yield* ProviderLinkDaily;

    if (globalThis.__ALCHEMY_RUNTIME__ || (yield* monitorMode.pipe(Effect.orDie)) !== "disabled")
      yield* Cloudflare.Workers.cron(monitorSchedule, ({ scheduledTime }) =>
        monitor.createBatch([scheduledRun(scheduledTime)]).pipe(Effect.asVoid),
      );

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
