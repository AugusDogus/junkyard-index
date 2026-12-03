import { AVIATION_ORIGIN } from "./aviation-yard-metadata";
import { JIMSIMPORT_ORIGIN } from "./jimsimport-yard-metadata";
import { CITYMOTORS_ORIGIN } from "./citymotors-yard-metadata";
import { SIX03_ORIGIN } from "./six03-yard-metadata";
import { DENTON_ORIGIN } from "./denton-html";
import { OEM_ORIGIN } from "./oem-html";
import { SCOTTS_ORIGIN } from "./scotts-yard-metadata";
import { ARMY_ORIGIN } from "./army-yard-metadata";
import { PARTSGALORE_INVENTORY_URL } from "./partsgalore-client";
import type { BristolStep } from "./bristol-delivery-receipt";
import { PRATT_ORIGIN } from "./pratt-html";
import { CENTRAL_ORIGIN } from "./central-yard-metadata";
import { NORTHWEST_ORIGIN } from "./northwest-yard-metadata";
import { collectProviderReceipts } from "./ordinary-provider-receipts";
import { retainPrivateCrawlBlob } from "./private-crawl-blob";

const ORIGINS = new Map([
  ["central", CENTRAL_ORIGIN],
  ["pratt", PRATT_ORIGIN],
  ["northwest", NORTHWEST_ORIGIN],
  ["partsgalore", new URL(PARTSGALORE_INVENTORY_URL).origin],
  ["army", ARMY_ORIGIN],
  ["aviation", AVIATION_ORIGIN],
  ["scotts", SCOTTS_ORIGIN],
  ["jimsimport", JIMSIMPORT_ORIGIN],
  ["oem", OEM_ORIGIN],
  ["denton", DENTON_ORIGIN],
  ["citymotors", CITYMOTORS_ORIGIN],
  ["six03", SIX03_ORIGIN],
]);

export function providerReceiptEnabled(source: string): boolean {
  return (
    ORIGINS.has(source) &&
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
  const origin = ORIGINS.get(source);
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
