import * as Cloudflare from "alchemy/Cloudflare";
import { Config, Effect } from "effect";
import { requestDatabase } from "../infrastructure/database.ts";
import { workerBuild } from "../infrastructure/worker-build.ts";
import { saveResponse } from "./remote-save.ts";
import { resolveIngestionStage } from "./stage-isolation.ts";

/** Where the database is. */
const BESIDE_DATABASE = "aws:us-east-1";

/**
 * Runs crawl saves beside the database. Placement only applies to `fetch`, so that is all it has:
 * a call over RPC would run wherever the caller is. Only the crawler can reach it.
 */
export class CrawlSaves extends Cloudflare.Worker<CrawlSaves, {}>()("CrawlSaves") {}

export default CrawlSaves.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };
    const { saveWorkerName } = yield* resolveIngestionStage;

    return {
      name: saveWorkerName,
      main: import.meta.url,
      build: workerBuild,
      workersDev: false,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat" as const] },
      limits: { cpuMs: 300_000 },
      placement: {
        region: yield* Config.NonEmptyString("CLOUD_PLACEMENT_REGION").pipe(
          Config.withDefault(BESIDE_DATABASE),
        ),
      },
    };
  }).pipe(Effect.orDie),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    return { fetch: saveResponse.pipe(Effect.provide(database)) };
  }),
);
