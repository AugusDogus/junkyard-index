import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";
import CrawlerLive, { Crawler } from "./src/crawler-worker.ts";
import ApiLive from "./src/api.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { databaseConnection } from "./alchemy.database.ts";
import CrawlBudgetLive, { CrawlBudget } from "./src/crawl-budget-worker.ts";
import CrawlEvidenceLive, { CrawlEvidence } from "./src/crawl-evidence.ts";
import NativeReceiptsLive, { NativeReceipts } from "./src/native-receipts-worker.ts";

import DashboardLive from "./src/dashboard.ts";
import MarketingLive from "./src/marketing.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

export const parallelSite = Effect.gen(function* () {
  yield* databaseConnection;
  const collector = yield* CrawlEvidence;
  yield* Crawler;

  if ((yield* Stage) === "parallel") {
    const { pickapartvaPublisher } = yield* Effect.promise(
      () => import("./alchemy.pickapartva.ts"),
    );

    yield* pickapartvaPublisher;
  }

  const nativeReceipts =
    (yield* Stage) === "parallel"
      ? yield* NativeReceipts.pipe(Effect.provide(NativeReceiptsLive))
      : undefined;

  return {
    crawlEvidenceUrl: collector.url,
    nativeReceiptsUrl: nativeReceipts?.url,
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
