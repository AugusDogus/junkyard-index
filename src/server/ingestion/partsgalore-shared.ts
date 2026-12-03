import { createHash } from "node:crypto";
import { configuredCrawlBudget } from "./crawl-permit";
import { crawlTraffic } from "./crawl-traffic";

export interface PartsGaloreRun {
  day: string;
  runId: string;
}

export const sharesPartsGaloreCatalog = () =>
  process.env.PARTSGALORE_CRAWL_OWNER !== undefined;

export async function readSharedPartsGaloreCatalog(
  run: PartsGaloreRun | undefined,
) {
  const budget = configuredCrawlBudget();

  if (!run || !budget || process.env.PARTSGALORE_CRAWL_OWNER !== "cloudflare")
    throw new Error(
      "Parts Galore shared acquisition requires a scheduled run and the private CrawlBudget configuration.",
    );

  const response = await crawlTraffic.exit(() =>
    fetch(budget.origin + "/v1/vercel/partsgalore/ordinary", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: "Bearer " + budget.key,
        "content-type": "application/json",
      },
      body: JSON.stringify(run),
    }),
  );
  const attempt = response.headers.get("x-partsgalore-attempt") ?? "";
  const sha256 = response.headers.get("x-partsgalore-sha256") ?? "";

  if (
    response.status !== 200 ||
    response.headers.get("x-origin-status") !== "200" ||
    response.headers.get("content-type") !== "application/octet-stream" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(attempt) ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    await response.body?.cancel();
    throw new Error(
      `Parts Galore shared response unavailable (HTTP ${response.status}). Prior inventory remains published. Check the enrolled run and its physical attempt before retrying.`,
    );
  }

  const bytes = new Uint8Array(await response.arrayBuffer());

  if (
    !bytes.length ||
    bytes.length > 5_000_000 ||
    createHash("sha256").update(bytes).digest("hex") !== sha256
  )
    throw new Error(
      "Parts Galore shared response does not match its sealed hash.",
    );

  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
