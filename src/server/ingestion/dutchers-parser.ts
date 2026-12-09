import { z } from "zod";
import {
  heavyTruckPartsParser,
  type HeavyTruckPartsRecord,
} from "./heavytruckparts-parser";
import {
  HtpStoreCensus,
  type HtpStoreSource,
  type HtpTarget,
} from "./heavytruckparts-store-census";
import { DUTCHERS_STORE_REF } from "./dutchers-yard-metadata";

const parser = heavyTruckPartsParser({
  attributes: "vin-only",
  supplier: "3987345",
  itemCategory: "Complete-Vehicle",
  title: "Complete Vehicle",
  location: "Sold by: Dutchers Inc Heavy Truck Div NY Location: MORRISVILLE NY",
});
export const dutchersItemId = parser.itemId;
export const DutchersRecordSchema = parser.recordSchema;
export type DutchersRecord = HeavyTruckPartsRecord;
export const DutchersPageSchema =
  HtpStoreCensus.pageSchema(DutchersRecordSchema);
export type DutchersPage = z.infer<typeof DutchersPageSchema>;
/** Dutcher's store, as the shared store census reads it. */
export const DUTCHERS_SOURCE: HtpStoreSource<DutchersRecord> = {
  ...DUTCHERS_STORE_REF,
  label: "Dutcher",
  cards: parser.cards,
};
/** One unsorted listing or year slice page of Dutcher's store. */
export function parseDutchersPage(raw: string, target: HtpTarget) {
  return DutchersPageSchema.parse(
    HtpStoreCensus.parse(raw, DUTCHERS_SOURCE, target),
  );
}
