import { Effect } from "effect";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { bristolPublication, type ClosedBristol } from "./inventory-changes.ts";
import { publishYardDirectory } from "../publication/directory.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";

export function reconcileBristolInventory(closed: ClosedBristol, commitClaimMs: number) {
  return Effect.gen(function* () {
    const { changedYards, newestArrival, ...counts } = yield* reconcileYardInventory(
      closed,
      commitClaimMs,
      bristolPublication,
    );

    const key = YardPath.key(bristolPublication);
    const affected = new Map(changedYards.map((yard) => [YardPath.key(yard), yard]));
    affected.set(key, { source: bristolPublication.source, code: bristolPublication.code });
    yield* publishYardDirectory({
      source: bristolPublication.source,
      committedAt: commitClaimMs,
      affected: [...affected.values()],
      accepted: new Set([key]),
      arrivals: new Map(newestArrival === null ? [] : [[key, newestArrival]]),
    });

    return counts;
  });
}
