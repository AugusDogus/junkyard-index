import { randomUUID } from "node:crypto";
import type { CrawlTraffic } from "./crawl-traffic";

export type CrawlCollector = {
  readonly url: string;
  readonly key: string;
};

/** Only the report is retried. Replaying a yard request would change the baseline. */
export async function deliverCrawlEvidence(
  collector: CrawlCollector,
  source: string,
  rows: ReturnType<CrawlTraffic["rows"]>,
  post: (input: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const delivered: string[] = [];
  let complete = true;
  for (let offset = 0; offset < rows.length; offset += 256) {
    const id = randomUUID();
    const body = JSON.stringify({
      id,
      stack: "vercel",
      source,
      rows: rows.slice(offset, offset + 256),
    });
    let failure: string = "transport failure";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await post(collector.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${collector.key}`,
            "content-type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(3000),
          redirect: "error",
        });
        await response.body?.cancel();
        if (response.status === 201 || response.status === 204) {
          failure = "";
          break;
        }
        failure = `HTTP ${response.status}`;
        if (response.status < 500) break;
      } catch {
        failure = "transport failure";
      }
    }
    if (!failure) delivered.push(id);
    if (failure) {
      complete = false;
      console.error(
        `Crawl evidence delivery failed for ${source}, report ${id} (${failure}). Exclude this observation period from rate comparisons and check the collector. The crawl result is preserved.`,
      );
    }
  }
  return complete ? delivered : null;
}
