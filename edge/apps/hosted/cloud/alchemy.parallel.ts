import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";

import CrawlerLive, { Crawler } from "./src/crawler-worker.ts";
import AccountLive from "./src/account.ts";
import ApiLive from "./src/api.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { donorPhotos } from "./src/photos/bucket.ts";
import { databaseConnection } from "./alchemy.database.ts";
import CrawlBudgetLive, { CrawlBudget } from "./src/crawl-budget-worker.ts";
import CrawlEvidenceLive, { CrawlEvidence } from "./src/crawl-evidence.ts";

import DashboardLive from "./src/dashboard.ts";
import MarketingLive from "./src/marketing.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

const previewLayers = Layer.mergeAll(ApiLive, AccountLive, DashboardLive, MarketingLive);

const fullLayers = Layer.mergeAll(CrawlerLive, CrawlBudgetLive, CrawlEvidenceLive, previewLayers);

export const parallelSite = Effect.gen(function* () {
  const stage = yield* Stage;

  if (stage.startsWith("pr-")) {
    return yield* Effect.gen(function* () {
      yield* databaseConnection;
      yield* donorPhotos;

      return {
        apiUrl: (yield* Api).url,
        marketingUrl: (yield* Marketing).url,
      };
    }).pipe(Effect.provide(previewLayers));
  }

  return yield* Effect.gen(function* () {
    yield* databaseConnection;
    yield* donorPhotos;
    const collector = yield* CrawlEvidence;
    yield* Crawler;

    return {
      crawlEvidenceUrl: collector.url,
      crawlBudgetUrl: (yield* CrawlBudget).url,
      apiUrl: (yield* Api).url,
      marketingUrl: (yield* Marketing).url,
    };
  }).pipe(Effect.provide(fullLayers));
});
