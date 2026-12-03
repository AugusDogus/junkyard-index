import { IngestionSource } from "@junkyard-index/inventory/source";

const priority = IngestionSource.literals.filter((source) => source !== "autorecycler");
const rank = new Map<string, number>(priority.map((source, index) => [source, index]));

export function keepsPublicVinplusOwner(
  source: "joliet" | "pickers" | "pipes" | "uwrench",
  owner: string,
) {
  return (rank.get(owner) ?? Number.POSITIVE_INFINITY) < (rank.get(source) ?? -1);
}
