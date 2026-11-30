import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import type { SearchSpec } from "./search.ts";

export const BuyerAccess = Schema.Struct({
  tier: Schema.Literals(["free", "lite", "full"]),
  hiddenSources: Schema.Array(IngestionSource),
});

export type BuyerAccess = typeof BuyerAccess.Type;

export function buyerPagination(
  access: BuyerAccess,
  requested: Pick<SearchSpec, "page" | "hitsPerPage">,
) {
  if (access.tier === "free") return { page: 0, hitsPerPage: 24 };

  return { page: requested.page, hitsPerPage: Math.min(requested.hitsPerPage, 100) };
}
