import type { PicknpullsaStreamResult } from "../src/server/ingestion/picknpullsa-connector";
import { PicknpullsaCursor } from "../src/server/ingestion/picknpullsa-cursor";

export async function soakPicknpullsaInventory(
  runChunk: (
    cursor: PicknpullsaCursor,
    maxPages: number,
  ) => Promise<PicknpullsaStreamResult>,
  maxPages = 40,
): Promise<PicknpullsaStreamResult> {
  let cursor: PicknpullsaCursor = PicknpullsaCursor.initial;
  let pagesProcessed = 0;
  for (let chunkIndex = 0; chunkIndex < 40; chunkIndex++) {
    const chunk = await runChunk(cursor, maxPages);
    pagesProcessed += chunk.pagesProcessed;
    const wire = PicknpullsaCursor.serialize(chunk.cursor);
    cursor = PicknpullsaCursor.parse(wire);
    if (chunk.status === "complete" && cursor.phase === "complete") {
      return { ...chunk, cursor, pagesProcessed };
    }
    if (chunk.pagesProcessed === 0) {
      throw new Error("Pick-N-Pull San Antonio soak made zero page progress");
    }
  }
  throw new Error("Pick-N-Pull San Antonio soak exceeded 40 chunk iterations");
}
