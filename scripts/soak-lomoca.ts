import type { LomocaStreamResult } from "../src/server/ingestion/lomoca-connector";
import { LomocaCursor } from "../src/server/ingestion/lomoca-cursor";

export async function soakLomocaInventory(
  runChunk: (
    cursor: LomocaCursor,
    maxPages: number,
  ) => Promise<LomocaStreamResult>,
  maxPages = 15,
): Promise<LomocaStreamResult> {
  let cursor: LomocaCursor = LomocaCursor.initial();
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 20; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = LomocaCursor.serialize(chunk.cursor);
    cursor = LomocaCursor.fromWire(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Lomoca Heavy Truck Parts soak made zero page progress");
    }
  }
  throw new Error(
    "Lomoca Heavy Truck Parts soak exceeded 20 chunk iterations",
  );
}
