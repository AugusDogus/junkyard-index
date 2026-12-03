import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PublicVinplusWorkflow } from "./infrastructure/vinplus-public-workflow.ts";
import { workerArtifact } from "./infrastructure/worker-artifact.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";

export class PublicVinplusPublisher extends Cloudflare.Worker<PublicVinplusPublisher, {}>()(
  "PublicVinplusPublisher",
) {}

export default PublicVinplusPublisher.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return {
      name: "junkyard-index-vinplus-public-publisher",
      main: import.meta.url,
      build: workerBuild,
      ...(yield* workerArtifact("VINPLUS_PUBLIC_PUBLISHER", "vinplus-public-publisher.js")),
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
    };
  }),
  Effect.gen(function* () {
    yield* PublicVinplusWorkflow;

    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }),
);
