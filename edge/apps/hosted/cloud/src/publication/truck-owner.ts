import { IngestionSource } from "@junkyard-index/inventory/source";

// The pinned legacy reconciliation order differs from the source registry at
// AutoRecycler and HeavyTruckParts. Keep the original choices for live owners.
const priority = IngestionSource.literals.filter(
  (source) => source !== "autorecycler" && source !== "heavytruckparts",
);

const beforeVinPlus = priority.indexOf("vinplus");

const ordered = [
  ...priority.slice(0, beforeVinPlus),
  "heavytruckparts",
  ...priority.slice(beforeVinPlus),
  "autorecycler",
];

const rank = new Map(ordered.map((source, index) => [source, index]));

export function keepsTruckOwner(source: "cstruck" | "dutchers" | "heavytruckparts", owner: string) {
  return (
    (rank.get(owner) ?? Number.POSITIVE_INFINITY) < (rank.get(source) ?? Number.POSITIVE_INFINITY)
  );
}
