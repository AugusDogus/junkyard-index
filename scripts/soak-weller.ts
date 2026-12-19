import type { WellerStreamResult } from "../src/server/ingestion/weller-connector";
import { WellerCursor } from "../src/server/ingestion/weller-cursor";

export async function soakWellerInventory(
  runChunk: (
    cursor: WellerCursor,
    maxPages: number,
  ) => Promise<WellerStreamResult>,
  maxPages = 10,
): Promise<WellerStreamResult> {
  let cursor: WellerCursor = WellerCursor.initial;
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 120; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = WellerCursor.serialize(chunk.cursor);
    cursor = WellerCursor.parse(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Weller Self Serve soak made zero page progress");
    }
  }
  throw new Error("Weller Self Serve soak exceeded 120 chunk iterations");
}
