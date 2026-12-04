import type { parseCentralModel } from "./model.ts";
import type { CentralRecord } from "./records.ts";

const identity = ([vin, year, title, , destination]: CentralRecord) =>
  JSON.stringify([vin, year, title, destination]);

/** Count each appearance. The closing pass may add arrivals and refresh optional
 * metadata above the badge. At or below the badge the entire page must repeat. */
export function checkCentralClosing(
  first: ReturnType<typeof parseCentralModel>,
  closing: ReturnType<typeof parseCentralModel>,
  badge: number,
) {
  if (first.hash === closing.hash) return;

  if (closing.records.length <= badge)
    throw new Error(
      "Central closing cards changed at or below the model badge. Preserve the previous inventory.",
    );
  const remaining = new Map<string, number>();

  for (const record of closing.records) {
    const key = identity(record);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  for (const record of first.records) {
    const key = identity(record),
      count = remaining.get(key) ?? 0;

    if (count === 0)
      throw new Error(
        "Central closing page lost or changed an opening donor. Preserve the previous inventory.",
      );
    remaining.set(key, count - 1);
  }
}
