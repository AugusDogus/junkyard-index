import {
  streamWeberbrothersInventory,
  type WeberbrothersOptions,
} from "./weberbrothers-connector";
import type { WeberbrothersDetailCache } from "./weberbrothers-detail-cache";

/** Step-only transport wiring. Never import into workflow-side cursor modules. */
export function streamWeberbrothersInventoryFromProvider<E, R>(
  options: Omit<WeberbrothersOptions<E, R>, "detailCache"> & {
    detailCache?: WeberbrothersDetailCache;
  },
) {
  return streamWeberbrothersInventory(options);
}
