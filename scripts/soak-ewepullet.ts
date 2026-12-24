import type { EwepulletStreamResult } from "../src/server/ingestion/ewepullet-connector";
import { EwepulletCursor } from "../src/server/ingestion/ewepullet-cursor";

export async function soakEwepulletInventory(
  runChunk: (
    cursor: EwepulletCursor,
    maxPages: number,
  ) => Promise<EwepulletStreamResult>,
  maxPages = 10,
): Promise<EwepulletStreamResult> {
  let cursor: EwepulletCursor = EwepulletCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 10; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = EwepulletCursor.serialize(chunk.cursor);
    cursor = EwepulletCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Nordstrom's Ewe Pullet soak made zero page progress");
    }
  }
  throw new Error("Nordstrom's Ewe Pullet soak exceeded 10 chunk iterations");
}
