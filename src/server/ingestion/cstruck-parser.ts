import { z } from "zod";
import { heavyTruckPartsParser } from "./heavytruckparts-parser";
import {
  heavyTruckPartsAnchors,
  heavyTruckPartsDocument,
  heavyTruckPartsHtmlDiagnostics,
  heavyTruckPartsText,
} from "./heavytruckparts-html";
import {
  HtpStoreCensus,
  type HtpStoreSource,
  type HtpTarget,
} from "./heavytruckparts-store-census";
import { CSTRUCK_CATALOG, CSTRUCK_STORE_REF } from "./cstruck-yard-metadata";

const parser = heavyTruckPartsParser({
  attributes: "vehicle-specs",
  supplier: "7131988",
  itemCategory: "Vehicle-For-Sale",
  title: "Vehicle For Sale",
  // The native card double-escapes the ampersand. Do not relax owner matching.
  location: "Sold by: C&amp;S Truck Sales Location: Pukwana SD",
});
export const CstruckRecordSchema = parser.recordSchema;
export type CstruckRecord = z.infer<typeof CstruckRecordSchema>;
export const CstruckPageSchema = HtpStoreCensus.pageSchema(CstruckRecordSchema);
export type CstruckPage = z.infer<typeof CstruckPageSchema>;
/** C&S's store, as the shared store census reads it. */
export const CSTRUCK_SOURCE: HtpStoreSource<CstruckRecord> = {
  ...CSTRUCK_STORE_REF,
  label: "C&S",
  cards: parser.cards,
};
export function parseCstruckStore(raw: string): number {
  const html = heavyTruckPartsDocument(raw),
    text = heavyTruckPartsText(html);
  if (
    ![
      "C&S Truck Sales",
      "605-894-4100",
      "24988 350th Ave",
      "Pukwana, SD 57370 USA",
    ].every((s) => text.includes(s))
  )
    throw new Error(
      `C&S store owner, published address or phone changed (${heavyTruckPartsHtmlDiagnostics(html)})`,
    );
  const links = heavyTruckPartsAnchors(html).filter(
    (a) => a.href === CSTRUCK_CATALOG,
  );
  const total = Number(
    /^Complete Vehicle - (\d+)$/.exec(links[0]?.text ?? "")?.[1],
  );
  if (
    links.length !== 1 ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 375
  )
    throw new Error("C&S store lacks a unique bounded Complete Vehicle count");
  return total;
}
/**
 * One unsorted listing or year slice page. Every C&S donor is native cab and
 * chassis, or a native flatbed trailer.
 */
export function parseCstruckPage(raw: string, target: HtpTarget): CstruckPage {
  const page = HtpStoreCensus.parse(raw, CSTRUCK_SOURCE, target);
  if (
    page.records.some(
      (r) =>
        r.description !== "CAB & CHASSIS" &&
        !(r.make === "TRAILER" && r.description === "FLATBED"),
    )
  )
    throw new Error(
      `C&S native donor description changed at ${HtpStoreCensus.url(CSTRUCK_SOURCE, target)}`,
    );
  return CstruckPageSchema.parse(page);
}
