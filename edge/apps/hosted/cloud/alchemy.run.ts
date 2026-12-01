import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Layer } from "effect";

import ApiLive, { Api } from "./src/api.ts";
import { databaseConnection } from "./alchemy.database.ts";
import CrawlEvidenceLive, { CrawlEvidence } from "./src/crawl-evidence.ts";

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Cloudflare.providers(),
    // The shared Cloudflare state Worker belongs to another project.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    yield* databaseConnection;
    const collector = yield* CrawlEvidence;

    return { crawlEvidenceUrl: collector.url, apiUrl: (yield* Api).url };
  }).pipe(Effect.provide(Layer.mergeAll(CrawlEvidenceLive, ApiLive))),
);
