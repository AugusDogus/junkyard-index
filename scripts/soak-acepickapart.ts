import type { AcepickapartStreamResult } from "../src/server/ingestion/acepickapart-connector";
import { AcepickapartCursor } from "../src/server/ingestion/acepickapart-cursor";

export async function soakAcepickapartInventory(
  runChunk: (
    cursor: AcepickapartCursor,
    maxPages: number,
  ) => Promise<AcepickapartStreamResult>,
  maxPages = 25,
): Promise<AcepickapartStreamResult> {
  let cursor: AcepickapartCursor = AcepickapartCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 15; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = AcepickapartCursor.serialize(chunk.cursor);
    cursor = AcepickapartCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Ace Pick-A-Part soak made zero page progress");
    }
  }
  throw new Error("Ace Pick-A-Part soak exceeded 15 chunk iterations");
}
