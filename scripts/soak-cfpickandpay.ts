import type { CfpickandpayStreamResult } from "../src/server/ingestion/cfpickandpay-connector";
import { CfpickandpayCursor } from "../src/server/ingestion/cfpickandpay-cursor";

export async function soakCfpickandpayInventory(
  runChunk: (
    cursor: CfpickandpayCursor,
    maxPages: number,
  ) => Promise<CfpickandpayStreamResult>,
  maxRequests = 1,
): Promise<CfpickandpayStreamResult> {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1)
    throw new Error(
      "Central Florida Pick & Pay soak requires at least 1 native GET request",
    );
  const cursor = CfpickandpayCursor.initial();
  const chunk = await runChunk(cursor, 1);
  const wire = JSON.stringify(chunk.cursor);
  if (Buffer.byteLength(wire) > 16 * 1024)
    throw new Error("Central Florida Pick & Pay checkpoint exceeds 16 KiB");
  const next = CfpickandpayCursor.fromWire(wire);
  if (chunk.status !== "complete" || next.phase !== "complete")
    throw new Error(
      "Central Florida Pick & Pay atomic soak did not reach complete phase",
    );
  return { ...chunk, cursor: next };
}
