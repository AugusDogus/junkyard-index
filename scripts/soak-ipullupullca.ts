import type { IPullUPullCaStreamResult } from "../src/server/ingestion/ipullupullca-connector";
import { IPullUPullCaCursor } from "../src/server/ingestion/ipullupullca-cursor";

export async function soakIPullUPullCaInventory(
  runChunk: (
    cursor: IPullUPullCaCursor,
    maxPages: number,
  ) => Promise<IPullUPullCaStreamResult>,
  maxRequests = 101,
): Promise<IPullUPullCaStreamResult> {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1)
    throw new Error(
      "iPull-uPull Canada soak requires a positive integer request budget",
    );
  let cursor = IPullUPullCaCursor.initial();
  let pagesProcessed = 0;
  while (pagesProcessed < maxRequests) {
    const budget = Math.min(8, maxRequests - pagesProcessed);
    const before = JSON.stringify(cursor);
    const chunk = await runChunk(cursor, budget);
    const wire = JSON.stringify(chunk.cursor);
    if (Buffer.byteLength(wire) > 8 * 1024 * 1024)
      throw new Error("iPull-uPull Canada serialized checkpoint exceeds 8 MiB");
    const next = IPullUPullCaCursor.fromWire(wire);
    if (
      !Number.isSafeInteger(chunk.pagesProcessed) ||
      chunk.pagesProcessed < 0 ||
      chunk.pagesProcessed > budget ||
      (chunk.status === "complete") !== (next.phase === "complete") ||
      (chunk.status === "paused" &&
        (chunk.pagesProcessed === 0 || wire === before || chunk.count !== 0))
    )
      throw new Error(
        "iPull-uPull Canada soak made no valid progress; retain the last checkpoint and inspect the native response",
      );
    pagesProcessed += chunk.pagesProcessed;
    cursor = next;
    if (chunk.status === "complete" || pagesProcessed === maxRequests)
      return { ...chunk, cursor, pagesProcessed };
  }
  throw new Error(
    "iPull-uPull Canada soak exhausted its request budget without a result",
  );
}
