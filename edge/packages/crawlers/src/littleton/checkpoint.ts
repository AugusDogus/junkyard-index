import { ordinarySha256 } from "../ordinary-document.ts";

export interface SeenStock {
  readonly stock: string;
  readonly hash: string;
  readonly firstQuery: number;
  readonly status: "available" | "incomplete";
  readonly vin: string | null;
}

export interface QueryReceipt {
  readonly hash: string;
  readonly count: number;
  readonly newStocks: number;
}

/** Match the field order of the original validated, serialized Workflow cursor. */
export function queryCursorDigest(
  contextHash: string,
  pairCount: number,
  seen: Iterable<SeenStock>,
  receipts: readonly QueryReceipt[],
) {
  const nextQuery = receipts.length;
  const stocks = [...seen];

  const progressHash = ordinarySha256(
    JSON.stringify({ contextHash, nextQuery, pairCount, seen: stocks, receipts }),
  );

  return ordinarySha256(
    JSON.stringify({
      phase: "queries",
      contextHash,
      progressHash,
      nextQuery,
      pairCount,
      seen: stocks,
      receipts,
    }),
  );
}

export function snapshotDigest(
  vehicles: readonly { vin: string; locationCode: string }[],
  observedVins: readonly string[],
) {
  const membership = vehicles
    .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
    .sort();

  return ordinarySha256(JSON.stringify([membership, [...new Set(observedVins)].sort()]));
}
