import type { JandjStreamResult } from "../src/server/ingestion/jandj-connector";
import { JandjCursor } from "../src/server/ingestion/jandj-cursor";

export async function soakJandjInventory(
  runChunk: (
    cursor: JandjCursor,
    maxPages: number,
  ) => Promise<JandjStreamResult>,
  maxPages = 25,
): Promise<JandjStreamResult> {
  let cursor: JandjCursor = JandjCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 20; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = JandjCursor.serialize(chunk.cursor);
    cursor = JandjCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("J & J Auto Wrecking soak made zero page progress");
    }
  }
  throw new Error("J & J Auto Wrecking soak exceeded 20 chunk iterations");
}
