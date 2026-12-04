import { z } from "zod";
import {
  heavyTruckPartsParser,
  type HeavyTruckPartsRecord,
} from "./heavytruckparts-parser";
import {
  dutchersAnchors,
  dutchersDivs,
  dutchersDocument,
} from "./dutchers-html";
import { HtpListing } from "./heavytruckparts-listing";
import {
  DUTCHERS_MAX_PAGES,
  DUTCHERS_PAGE_SIZE,
  dutchersCatalogUrl,
  type DutchersDirection,
} from "./dutchers-yard-metadata";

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
export const DutchersPageSchema = z
  .object({
    direction: z.enum(["DESC", "ASC"]),
    page: z.number().int().min(1).max(DUTCHERS_MAX_PAGES),
    next: z.boolean(),
    last: z.number().int().min(1).max(DUTCHERS_MAX_PAGES).nullable(),
    records: z.array(DutchersRecordSchema).max(DUTCHERS_PAGE_SIZE),
  })
  .strict();
export type DutchersPage = z.infer<typeof DutchersPageSchema>;

/**
 * One page of a year order. Its own Next and Last links set the listing's
 * extent; `total` is the store page counter, checked within
 * `HtpListing.storeTolerance` (see `HtpListing`).
 */
export function parseDutchersCatalog(
  raw: string,
  direction: DutchersDirection,
  page: number,
  total: number,
): DutchersPage {
  const html = dutchersDocument(raw);
  if (
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > DUTCHERS_MAX_PAGES * DUTCHERS_PAGE_SIZE ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > DUTCHERS_MAX_PAGES
  )
    throw new Error(
      "Dutcher catalog page or store total is outside the native bound",
    );
  const regions = dutchersDivs(html, "search_result_div"),
    region = regions[0];
  if (regions.length !== 1 || region === undefined)
    throw new Error("Dutcher native inventory region is absent or repeated");
  const records = parser.cards(region);
  if (new Set(records.map((r) => r.id)).size !== records.length)
    throw new Error(
      "Dutcher native page size or within-page item uniqueness does not reconcile",
    );
  return DutchersPageSchema.parse({
    direction,
    page,
    ...HtpListing.controls({
      label: "Dutcher",
      direction,
      page,
      items: records.length,
      store: total,
      anchors: dutchersAnchors(region),
      url: dutchersCatalogUrl,
    }),
    records,
  });
}
