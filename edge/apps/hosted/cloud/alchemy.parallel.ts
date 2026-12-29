import { Stage } from "alchemy/Stage";
import { Effect, Layer } from "effect";

import AccountLive from "./src/account.ts";
import ApiLive from "./src/api.ts";
import { Api } from "./src/infrastructure/api-worker.ts";
import { donorPhotos } from "./src/photos/bucket.ts";
import { databaseConnection } from "./alchemy.database.ts";
import { crawlReceipts, crawlReports } from "./src/infrastructure/retired-buckets.ts";

import SnapshotsLive, { Snapshots } from "./src/snapshot-worker.ts";
import SitePagesLive, { SitePages } from "./src/site-worker.ts";
import DashboardLive from "./src/dashboard.ts";
import MarketingLive from "./src/marketing.ts";
import { Marketing } from "./src/infrastructure/marketing-worker.ts";

const siteLayers = Layer.mergeAll(ApiLive, AccountLive, DashboardLive, MarketingLive);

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
    }).pipe(Effect.provide(siteLayers));
  }

  return yield* Effect.gen(function* () {
    yield* databaseConnection;
    yield* donorPhotos;
    yield* crawlReceipts;
    yield* crawlReports;
    yield* Snapshots;
    yield* SitePages;

    return {
      apiUrl: (yield* Api).url,
      marketingUrl: (yield* Marketing).url,
    };
  }).pipe(Effect.provide(Layer.mergeAll(siteLayers, SnapshotsLive, SitePagesLive)));
});
