import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { HollanderDaily } from "./infrastructure/hollander-daily.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class HollanderParser extends Cloudflare.Worker<HollanderParser, {}>()("HollanderParser") {}

export default HollanderParser.make(
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      compatibility: { date: "2026-09-18" },
    };
  }),
  Effect.gen(function* () {
    yield* HollanderDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
