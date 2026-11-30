import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect } from "effect";

import CrawlEvidenceLive, { CrawlEvidence } from "./src/crawl-evidence.ts";

export default Alchemy.Stack(
  "junkyard-index-rewrite",
  {
    providers: Cloudflare.providers(),
    // The shared Cloudflare state Worker belongs to another project.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const collector = yield* CrawlEvidence;

    return { crawlEvidenceUrl: collector.url };
  }).pipe(Effect.provide(CrawlEvidenceLive)),
);
