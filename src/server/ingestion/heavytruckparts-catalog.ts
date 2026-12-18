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
import type { HeavyTruckPartsRecord } from "./heavytruckparts-record";
import { HTP_ORIGIN, type HtpSupplier } from "./heavytruckparts-yard-metadata";

export function htpRecordParser(s: HtpSupplier) {
  return heavyTruckPartsParser({ ...s, attributes: "marketplace" });
}
/** A marketplace supplier's store, as the shared store census reads it. */
export function htpStoreSource(
  s: HtpSupplier,
): HtpStoreSource<HeavyTruckPartsRecord> {
  return {
    label: `HTP ${s.code}`,
    supplier: s.supplier,
    store: s.store,
    cards: htpRecordParser(s).cards,
  };
}
export function parseHtpStore(raw: string, s: HtpSupplier): number {
  const html = heavyTruckPartsDocument(raw),
    text = heavyTruckPartsText(html);
  const missingClaims = s.storeClaims.filter((claim) => !text.includes(claim));
  if (missingClaims.length > 0)
    throw new Error(
      `HTP ${s.code} store identity or physical address changed (missing=${missingClaims.join("|")}, ${heavyTruckPartsHtmlDiagnostics(html)})`,
    );
  const links = heavyTruckPartsAnchors(html).filter(
    (a) =>
      a.href ===
      `${HTP_ORIGIN}/search/Any/Any/Complete-Vehicle?fltpc=${s.supplier}&store=${s.store}`,
  );
  const total = Number(
    /^Complete Vehicle - (\d+)$/.exec(links[0]?.text ?? "")?.[1],
  );
  if (
    links.length !== 1 ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 2000
  )
    throw new Error(`HTP ${s.code} lacks a unique bounded store count`);
  return total;
}
/** One unsorted listing or year slice page of a supplier's store. */
export function parseHtpPage(raw: string, s: HtpSupplier, target: HtpTarget) {
  return HtpStoreCensus.parse(raw, htpStoreSource(s), target);
}
