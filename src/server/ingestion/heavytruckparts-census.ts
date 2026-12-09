import { z } from "zod";
import { heavyTruckPartsRecord } from "./heavytruckparts-record";
import { htpStoreSource } from "./heavytruckparts-catalog";
import { HtpStoreCensus } from "./heavytruckparts-store-census";
import type { HtpSupplier } from "./heavytruckparts-yard-metadata";

export { HtpCensusDrift } from "./heavytruckparts-listing";
/** A listing or year slice page with the pagination it published. */
export function htpPageSchema(s: HtpSupplier) {
  return HtpStoreCensus.pageSchema(
    heavyTruckPartsRecord({ ...s, attributes: "marketplace" }).recordSchema,
  );
}
export type HtpPage = z.infer<ReturnType<typeof htpPageSchema>>;

/**
 * The listing extent of a supplier's census, checked against the store
 * counter. Run it only after a closing store read matches `store`.
 */
export function htpExtent(
  s: HtpSupplier,
  pages: readonly HtpPage[],
  store: number,
) {
  return HtpStoreCensus.extent(pages, store, htpStoreSource(s));
}
/** The next native page of a supplier's census, or null once it is complete. */
export function htpNextTarget(s: HtpSupplier, pages: readonly HtpPage[]) {
  return HtpStoreCensus.next(pages, htpStoreSource(s));
}
/**
 * Every item of a supplier's complete census; see `HtpStoreCensus`. The
 * store counter only cross-checks the listing, in `htpExtent`.
 */
export function htpRoster(s: HtpSupplier, pages: readonly HtpPage[]) {
  return HtpStoreCensus.census(pages, htpStoreSource(s)).records;
}
