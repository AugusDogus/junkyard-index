import type { LuckyselfserveStreamResult } from "../src/server/ingestion/luckyselfserve-connector";
import { LuckyselfserveCursor } from "../src/server/ingestion/luckyselfserve-cursor";

export async function soakLuckyselfserveInventory(
  runChunk: (
    cursor: LuckyselfserveCursor,
    maxPages: number,
  ) => Promise<LuckyselfserveStreamResult>,
  maxPages = 10,
): Promise<LuckyselfserveStreamResult> {
  let cursor: LuckyselfserveCursor = LuckyselfserveCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 60; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = LuckyselfserveCursor.serialize(chunk.cursor);
    cursor = LuckyselfserveCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Lucky's Self Serve soak made zero page progress");
    }
  }
  throw new Error("Lucky's Self Serve soak exceeded 60 chunk iterations");
}
