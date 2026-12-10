import { retainPrivateCrawlBlob } from "./private-crawl-blob";
import type { ChesterfieldAcceptedSnapshot } from "./chesterfield-chunk-receipt";
import type { CapturePorts } from "./chesterfield-observed";
import { wireHash } from "./chesterfield-wire";

export function configuredChesterfieldArchive(
  runId: string,
  blobToken: string,
): CapturePorts | null {
  if (process.env.CHESTERFIELD_PASSIVE_CAPTURE !== "true") return null;
  const origin = process.env.CRAWL_BUDGET_ORIGIN,
    key = process.env.CRAWL_BUDGET_VERCEL_KEY;
  if (
    !origin ||
    !/^https:\/\/junkyard-index-rewrite-crawlbu[a-z0-9-]+\.augusdogus\.workers\.dev$/.test(
      origin,
    ) ||
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      runId,
    )
  ) {
    console.error(
      "Chesterfield passive capture is unavailable. Restore the private CrawlBudget origin, credential and run UUID. The ordinary crawl is continuing.",
    );
    return null;
  }
  return {
    async send(id, headers, bytes, signal) {
      const r = await fetch(
        origin + "/v1/vercel/chesterfield/attempt/" + id + "/observed",
        {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { ...headers, authorization: "Bearer " + key },
          body: new Uint8Array(bytes),
        },
      );
      try {
        await r.body?.cancel();
      } catch {
        return { reason: "response-cancel-failed", httpStatus: r.status };
      }
      if (r.status !== 204)
        return { reason: "unexpected-status", httpStatus: r.status };
      if (r.headers.get("etag") !== '"' + headers["x-native-sha256"] + '"')
        return { reason: "etag-mismatch", httpStatus: r.status };
    },
    async retain(journal) {
      const bytes = Buffer.from(JSON.stringify(journal));
      const sha = wireHash(bytes);
      const path =
        "chesterfield-observations/" +
        new Date(journal.startedAt).toISOString().slice(0, 10) +
        "/" +
        runId +
        "/" +
        journal.chunkId +
        "-" +
        sha +
        ".json";
      await retainPrivateCrawlBlob(
        path,
        bytes,
        blobToken,
        "application/json",
        "Chesterfield",
      );
    },
  };
}

export async function retainChesterfieldAccepted(
  value: ChesterfieldAcceptedSnapshot,
  token: string,
) {
  const bytes = Buffer.from(JSON.stringify(value));
  const day = new Date(value.ordinary.acceptedAt).toISOString().slice(0, 10);
  const path = `chesterfield-accepted/${day}/${value.ordinary.legacyRunId}/${wireHash(bytes)}.json`;
  await retainPrivateCrawlBlob(
    path,
    bytes,
    token,
    "application/json",
    "Chesterfield",
  );
}
