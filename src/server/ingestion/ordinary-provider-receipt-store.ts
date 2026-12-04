import { PONTIAC_ORIGIN } from "./pontiac-yard-metadata";
import { NVPAP_ORIGIN } from "./nvpap-yard-metadata";
import { GOPULLIT_ORIGIN } from "./gopullit-pages";
import { BYOT_ORIGIN } from "./byot-directory";
import { IPULLUPULL_ORIGIN } from "./ipullupull-controls";
import { AVIATION_ORIGIN } from "./aviation-yard-metadata";
import { JIMSIMPORT_ORIGIN } from "./jimsimport-yard-metadata";
import { OEM_ORIGIN } from "./oem-html";
import { SANDW_ORIGIN } from "./sandw-yard-metadata";
import { SCOTTS_ORIGIN } from "./scotts-yard-metadata";
import { ARMY_ORIGIN } from "./army-yard-metadata";
import { PARTSGALORE_INVENTORY_URL } from "./partsgalore-client";
import type { BristolStep } from "./bristol-delivery-receipt";
import { PRATT_ORIGIN } from "./pratt-html";
import { CENTRAL_ORIGIN } from "./central-yard-metadata";
import { NORTHWEST_ORIGIN } from "./northwest-yard-metadata";
import { FENIX_ORIGIN } from "./fenix-yard-metadata";
import { WEBERBROTHERS_ORIGIN } from "./weberbrothers-yard-metadata";
import { HTP_ORIGIN } from "./heavytruckparts-yard-metadata";
import { collectProviderReceipts } from "./ordinary-provider-receipts";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";

import { vinplusPublicReceiptSource } from "./vinplus-public-receipt-targets";

import { TRITOWN_ORIGIN } from "./tritown-yard-metadata";

const ORIGINS = new Map([
  ["tritown", TRITOWN_ORIGIN],
  ["nvpap", NVPAP_ORIGIN],
  ["pontiac", PONTIAC_ORIGIN],
  ["central", CENTRAL_ORIGIN],
  ["pratt", PRATT_ORIGIN],
  ["northwest", NORTHWEST_ORIGIN],
  ["partsgalore", new URL(PARTSGALORE_INVENTORY_URL).origin],
  ["army", ARMY_ORIGIN],
  ["fenix", FENIX_ORIGIN],
  ["weberbrothers", WEBERBROTHERS_ORIGIN],
  ["cstruck", HTP_ORIGIN],
  ["dutchers", HTP_ORIGIN],
  ["heavytruckparts", HTP_ORIGIN],
  ["aviation", AVIATION_ORIGIN],
  ["scotts", SCOTTS_ORIGIN],
  ["sandw", SANDW_ORIGIN],
  ["jimsimport", JIMSIMPORT_ORIGIN],
  ["oem", OEM_ORIGIN],
  ["gopullit", GOPULLIT_ORIGIN],
  ["byot", BYOT_ORIGIN],
  ["ipullupull", IPULLUPULL_ORIGIN],
]);

export function providerReceiptEnabled(source: string): boolean {
  return (
    (ORIGINS.has(source) || vinplusPublicReceiptSource(source)) &&
    process.env.VERCEL === "1" &&
    process.env.VERCEL_ENV === "production" &&
    process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES?.split(",").includes(
      source,
    ) === true
  );
}

export function configuredProviderReceipts(
  source: string,
  runId: string,
  step: BristolStep | undefined,
  token: string,
) {
  const origin =
    ORIGINS.get(source) ??
    (vinplusPublicReceiptSource(source) ? "vinplus-public" : null);
  if (
    !origin ||
    !step ||
    step.runId !== runId ||
    !providerReceiptEnabled(source) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      runId,
    ) ||
    !step.stepId ||
    step.stepId.length > 256 ||
    !Number.isSafeInteger(step.attempt) ||
    step.attempt < 1
  )
    return null;
  return collectProviderReceipts(source, origin, step, (path, bytes) =>
    retainPrivateCrawlBlob(path, bytes, token, "application/gzip", source),
  );
}
