import { Effect } from "effect";
import { bristolPublication, type ClosedBristol } from "./inventory-changes.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";

export function reconcileBristolInventory(closed: ClosedBristol, commitClaimMs: number) {
  return reconcileYardInventory(closed, commitClaimMs, bristolPublication).pipe(
    Effect.map(({ changedYards: _affected, newestArrival: _arrival, ...result }) => result),
  );
}
