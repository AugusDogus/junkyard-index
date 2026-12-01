import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Command from "alchemy/Command";
import { Stage } from "alchemy/Stage";
import { strickerWorkflowName } from "./src/stricker-canary-contract.ts";
import StrickerCanaryLive, { StrickerCanary } from "./src/stricker-canary-worker.ts";
import { Effect, Layer } from "effect";

import CrawlerLive, { Crawler } from "./src/crawler-worker.ts";
import ApiLive from "./src/api.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { databaseConnection } from "./alchemy.database.ts";
import CrawlBudgetLive, { CrawlBudget } from "./src/crawl-budget-worker.ts";
import CrawlEvidenceLive, { CrawlEvidence } from "./src/crawl-evidence.ts";

import DashboardLive from "./src/dashboard.ts";
import MarketingLive from "./src/marketing.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

const parallelSite = Effect.gen(function* () {
  yield* databaseConnection;
  const collector = yield* CrawlEvidence;
  yield* Crawler;

  return {
    crawlEvidenceUrl: collector.url,
    crawlBudgetUrl: (yield* CrawlBudget).url,
    apiUrl: (yield* Api).url,
    marketingUrl: (yield* Marketing).url,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      CrawlerLive,
      CrawlBudgetLive,
      CrawlEvidenceLive,
      ApiLive,
      DashboardLive,
      MarketingLive,
    ),
  ),
);

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Command.providers()),
    // The shared Cloudflare state Worker belongs to another project.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    if ((yield* Stage) !== "stricker-canary") return yield* parallelSite;
    const canary = yield* StrickerCanary.pipe(Effect.provide(StrickerCanaryLive));

    return { strickerCanaryWorker: canary.workerName, strickerWorkflowName };
  }),
);
