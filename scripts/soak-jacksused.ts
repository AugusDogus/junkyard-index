import type { JacksusedStreamResult } from "../src/server/ingestion/jacksused-connector";
import { JacksusedCursor } from "../src/server/ingestion/jacksused-cursor";

export async function soakJacksusedInventory(
  runChunk: (
    cursor: JacksusedCursor,
    maxPages: number,
  ) => Promise<JacksusedStreamResult>,
  maxPages = 15,
): Promise<JacksusedStreamResult> {
  let cursor: JacksusedCursor = JacksusedCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 20; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = JacksusedCursor.serialize(chunk.cursor);
    cursor = JacksusedCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error(
        "Jack's Used Auto Parts soak made zero page progress",
      );
    }
  }
  throw new Error(
    "Jack's Used Auto Parts soak exceeded 20 chunk iterations",
  );
}
