import { createHash } from "node:crypto";
import { NVPAP_FIRST_YEAR, NVPAP_LAST_YEAR } from "./nvpap-cursor";
import {
  NVPAP_CONTACT_PATH,
  NVPAP_ORIGIN,
  NVPAP_STOCK_PATH,
  nvpapStockBody,
} from "./nvpap-yard-metadata";
import type { OrdinaryProviderArchive } from "./ordinary-provider-archive";

type Attempt = Pick<
  OrdinaryProviderArchive["attempts"][number],
  "method" | "target" | "requestSha256" | "yard" | "status"
> & { document: { text: string } | null };

const pagesPerYard = 1 + (NVPAP_LAST_YEAR - NVPAP_FIRST_YEAR + 1);
const totalPages = 2 * pagesPerYard;

function matchesControl(attempt: Attempt, page: number | null) {
  const hash = createHash("sha256");
  if (page === null)
    return (
      attempt.method === "GET" &&
      attempt.target === NVPAP_ORIGIN + NVPAP_CONTACT_PATH &&
      attempt.yard === undefined &&
      attempt.requestSha256 === hash.digest("hex")
    );
  const yard = page < pagesPerYard ? "1074" : "1075";
  const offset = page % pagesPerYard;
  const year = offset === 0 ? 0 : NVPAP_FIRST_YEAR + offset - 1;
  return (
    attempt.method === "POST" &&
    attempt.target === NVPAP_ORIGIN + NVPAP_STOCK_PATH &&
    attempt.yard === yard &&
    attempt.requestSha256 ===
      hash.update(nvpapStockBody(yard, year)).digest("hex")
  );
}

export function validateNvpapChunkDocuments(
  attempts: readonly Attempt[],
  before: number,
  after: number,
  final: boolean,
) {
  if (
    !Number.isSafeInteger(before) ||
    !Number.isSafeInteger(after) ||
    before < 0 ||
    after <= before ||
    after - before > 32 ||
    after > totalPages ||
    final !== (after === totalPages)
  )
    throw new Error(
      "Nevada archive has an invalid checkpoint page range or terminal.",
    );
  // Every invocation reads the yard directory before resuming its POST sequence.
  let page: number | null = null;
  let retries = 0;
  for (const attempt of attempts) {
    if (page === after || !matchesControl(attempt, page))
      throw new Error(
        "Nevada archive request differs from the expected directory, yard or year.",
      );
    if (attempt.document === null) {
      retries++;
      if (
        retries > 2 ||
        (attempt.status !== null &&
          ![429, 502, 503, 504].includes(attempt.status))
      )
        throw new Error(
          "Nevada archive contains an unexplained failed request.",
        );
      continue;
    }
    if (attempt.status !== 200)
      throw new Error(
        "Nevada archive requires a complete HTTP 200 for each accepted control.",
      );
    page = page === null ? before : page + 1;
    retries = 0;
  }
  if (page !== after)
    throw new Error(
      "Nevada archive is missing a winning directory or stock response.",
    );
}
