import type { CrawlReport } from "@junkyard-index/crawl-evidence";
import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect } from "effect";
import { sha256 } from "./native-archive/body.ts";

export function storeCrawlReport(
  bucket: R2.ReadWriteBucketClient,
  report: typeof CrawlReport.Type,
  attemptId?: string,
) {
  const path = `v1/${report.stack}/${report.source}/${report.id}.json`;
  const body = JSON.stringify(report);
  const digest = sha256(body);

  return Effect.gen(function* () {
    const created = yield* bucket.put(path, body, {
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: attemptId === undefined ? { digest } : { digest, attemptId },
    });

    if (created !== null) return 201;
    const prior = yield* bucket.head(path);

    return prior?.customMetadata?.digest === digest && prior.customMetadata.attemptId === attemptId
      ? 204
      : 409;
  }).pipe(Effect.provide(RuntimeContext.phantom));
}
