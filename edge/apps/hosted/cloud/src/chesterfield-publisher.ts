import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { ChesterfieldDaily } from "./infrastructure/chesterfield-daily.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class ChesterfieldPublisher extends Cloudflare.Worker<ChesterfieldPublisher, {}>()(
  "ChesterfieldPublisher",
) {}

export default ChesterfieldPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-chesterfield-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("CHESTERFIELD_PUBLISHER", "chesterfield-publisher.js", [
        "chesterfield-publisher.js.map",
      ])),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* ChesterfieldDaily;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
