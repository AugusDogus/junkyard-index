import type { Route34StreamResult } from "../src/server/ingestion/route34-connector";
import { Route34Cursor } from "../src/server/ingestion/route34-cursor";

export async function soakRoute34Inventory(
  runChunk: (
    cursor: Route34Cursor,
    maxPages: number,
  ) => Promise<Route34StreamResult>,
  maxRequests = 1,
): Promise<Route34StreamResult> {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1)
    throw new Error(
      "Route 34 U-PULL-M soak requires at least 1 native GET request",
    );
  const cursor = Route34Cursor.initial();
  const chunk = await runChunk(cursor, 1);
  const wire = JSON.stringify(chunk.cursor);
  if (Buffer.byteLength(wire) > 16 * 1024)
    throw new Error("Route 34 U-PULL-M checkpoint exceeds 16 KiB");
  const next = Route34Cursor.fromWire(wire);
  if (chunk.status !== "complete" || next.phase !== "complete")
    throw new Error(
      "Route 34 U-PULL-M atomic soak did not reach complete phase",
    );
  return { ...chunk, cursor: next };
}
