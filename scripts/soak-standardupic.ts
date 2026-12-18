import type { StandardupicStreamResult } from "../src/server/ingestion/standardupic-connector";
import { StandardupicCursor } from "../src/server/ingestion/standardupic-cursor";

export async function soakStandardupicInventory(
  runChunk: (
    cursor: StandardupicCursor,
    maxPages: number,
  ) => Promise<StandardupicStreamResult>,
  maxRequests = 2,
): Promise<StandardupicStreamResult> {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 2)
    throw new Error(
      "Standard Auto Wreckers soak requires at least 2 native GET requests",
    );
  const cursor = StandardupicCursor.initial();
  const chunk = await runChunk(cursor, 2);
  const wire = JSON.stringify(chunk.cursor);
  if (Buffer.byteLength(wire) > 16 * 1024)
    throw new Error("Standard Auto Wreckers checkpoint exceeds 16 KiB");
  const next = StandardupicCursor.fromWire(wire);
  if (chunk.status !== "complete" || next.phase !== "complete")
    throw new Error(
      "Standard Auto Wreckers atomic soak did not reach complete phase",
    );
  return { ...chunk, cursor: next };
}
