import { randomUUID } from "node:crypto";
import type { BristolReceipt } from "./bristol-delivery-receipt";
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
  record?: (value: BristolReceipt) => Promise<void>,
) {
  const delivered: string[] = [];
  let complete = true;
  const batches = Array.from(
    { length: Math.ceil(rows.length / 256) },
    (_, i) => ({
      id: randomUUID(),
      rows: rows.slice(i * 256, (i + 1) * 256),
    }),
  );
  if (record)
    await record({
      kind: "plan",
      batches: batches.map(({ id, rows }) => ({
        id,
        rows: rows.length,
        dispatches: rows.reduce(
          (n, row) => (row.outcome.kind === "cached" ? n : n + row.count),
          0,
        ),
      })),
    });
  for (const { id, rows: batch } of batches) {
    const body = JSON.stringify({
      id,
      stack: "vercel",
      source,
      rows: batch,
    });
    let failure: string = "transport failure";
    const attempts: (number | "transport")[] = [];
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
        attempts.push(response.status);
        if (response.status === 201 || response.status === 204) {
          failure = "";
          break;
        }
        failure = `HTTP ${response.status}`;
        if (response.status < 500) break;
      } catch {
        attempts.push("transport");
        failure = "transport failure";
      }
    }
    if (record) await record({ kind: "terminal", id, attempts });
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
