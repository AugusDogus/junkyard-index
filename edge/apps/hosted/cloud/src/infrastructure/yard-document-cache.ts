import { Effect } from "effect";
import { createDocumentEdgeCache } from "./published-snapshot-cache.ts";

const yardDocumentCache = createDocumentEdgeCache({
  freshOrigin: "https://yard-document-cache.internal/v1",
  /** Served only when the inventory read fails, so it outlives the fresh copy. */
  lastGoodOrigin: "https://yard-document-cache.internal/last-good/v1",
  freshTtlSeconds: 300,
  lastGoodTtlSeconds: 3 * 86_400,
  contentType: "application/json; charset=utf-8",
});

export const readCachedYardDocument = yardDocumentCache.read;
export const readLastGoodYardDocument = yardDocumentCache.readLastGood;
export const writeCachedYardDocument = yardDocumentCache.write;

/** Reads a yard's inventory, surviving a brief database failure: a 5xx answer
 * falls back to the last good document, or one more read when there is none. */
export function readYardWithFallback<A extends { readonly status: number }, E, R>(
  read: Effect.Effect<A, E, R>,
  lastGood: Effect.Effect<string | null>,
): Effect.Effect<
  | { readonly kind: "read"; readonly lookup: A }
  | { readonly kind: "lastGood"; readonly json: string },
  E,
  R
> {
  return Effect.gen(function* () {
    const lookup = yield* read;

    if (lookup.status < 500) return { kind: "read" as const, lookup };

    const json = yield* lastGood;

    if (json !== null) return { kind: "lastGood" as const, json };

    return { kind: "read" as const, lookup: yield* read };
  });
}
