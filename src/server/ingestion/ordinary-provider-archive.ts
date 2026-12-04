import { validatePontiacDonorReceipts } from "./pontiac-donor-receipts";
import { pontiacDetailId } from "./pontiac-receipt-target";
import { validateNvpapChunkDocuments } from "./nvpap-chunk-documents";
import { validateGopullitChunkDocuments } from "./gopullit-chunk-documents";
import { validateTritownChunkDocuments } from "./tritown-chunk-documents";
import { SANDW_CENSUS_REQUESTS } from "./sandw-yard-metadata";
import { vinplusPublicReceiptSource } from "./vinplus-public-receipt-targets";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod/v4";
import {
  ordinaryProviderCountsPage,
  ordinaryProviderTargetAllowed,
} from "./ordinary-provider-target";

export const MAX_ORDINARY_PROVIDER_ATTEMPTS = 64;
export const MAX_ORDINARY_PROVIDER_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ORDINARY_PROVIDER_ARCHIVE_BYTES = 24 * 1024 * 1024;

// iPull-uPull is one logical checkpoint, including the eligible yard directory,
// one export and the media census. Bound the atomic evidence independently.
export function ordinaryProviderLimits(source: string) {
  return source === "ipullupull"
    ? {
        attempts: 224,
        bodyBytes: 64 * 1024 * 1024,
        archiveBytes: 96 * 1024 * 1024,
      }
    : {
        attempts: MAX_ORDINARY_PROVIDER_ATTEMPTS,
        bodyBytes: MAX_ORDINARY_PROVIDER_BODY_BYTES,
        archiveBytes: MAX_ORDINARY_PROVIDER_ARCHIVE_BYTES,
      };
}

export const ordinaryProviderDigest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export function ordinaryProviderSnapshotDigest(
  vehicles: readonly { vin: string; locationCode: string }[],
  observedVins: readonly string[],
) {
  const membership = vehicles
    .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
    .sort();
  return ordinaryProviderDigest(
    JSON.stringify([membership, [...new Set(observedVins)].sort()]),
  );
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative().safe();
const time = count.nullable();
const bodySize = count.min(1).max(MAX_ORDINARY_PROVIDER_BODY_BYTES);
const nativeUtf8 = z.strictObject({
  bytes: bodySize,
  sha256: digest,
  bom: z.boolean(),
});
export type OrdinaryProviderUtf8 = z.infer<typeof nativeUtf8>;
const bom = Uint8Array.of(0xef, 0xbb, 0xbf);

export function ordinaryProviderUtf8(text: string, leadingBom: boolean) {
  return leadingBom
    ? Buffer.concat([bom, Buffer.from(text)])
    : Buffer.from(text);
}

export const OrdinaryProviderArchive = z.strictObject({
  version: z.literal(1),
  encoding: z.literal("parser-input-utf8"),
  source: z.string().regex(/^[a-z0-9]+$/),
  step: z.strictObject({
    runId: z.uuid(),
    stepId: z.string().min(1).max(256),
    attempt: count.min(1),
  }),
  checkpoint: z.strictObject({
    beforeSha256: digest,
    afterSha256: digest,
    pagesBefore: count,
    pagesAfter: count,
    snapshotSha256: digest,
  }),
  attempts: z
    .array(
      z.strictObject({
        target: z.url(),
        yard: z
          .string()
          .regex(/^(?:[a-z0-9-]+|IPULLUPULL-[A-Z-]+)$/)
          .optional(),
        method: z.enum(["GET", "POST"]),
        requestSha256: digest,
        sentAt: count,
        receivedAt: time,
        finishedAt: time,
        status: z.number().int().min(200).max(599).nullable(),
        browser: z
          .strictObject({
            requestId: z.string().min(1).max(200),
            mimeType: z.string().min(1).max(200),
          })
          .optional(),
        missingDetail: z.literal(true).optional(),
        document: z
          .strictObject({
            text: z.string().min(1).max(MAX_ORDINARY_PROVIDER_BODY_BYTES),
            bytes: bodySize,
            sha256: digest,
            nativeUtf8: nativeUtf8.optional(),
          })
          .nullable(),
      }),
    )
    .max(ordinaryProviderLimits("ipullupull").attempts),
});

export type OrdinaryProviderArchive = z.infer<typeof OrdinaryProviderArchive>;

type WinningRun = {
  source: string;
  origin: string;
  runId: string;
  startCursor: string;
  terminalCursor: string;
  pages: number;
};

type Segment = { pathname: string; compressed: Uint8Array };

export const ordinaryProviderDirectory = (
  source: string,
  runId: string,
  pagesBefore: number,
  pagesAfter: number,
) => `ordinary-provider/v1/${source}/${runId}/${pagesBefore}-${pagesAfter}/`;

export function ordinaryProviderArchiveBytes(archive: OrdinaryProviderArchive) {
  const raw = Buffer.from(JSON.stringify(archive));
  if (raw.length > ordinaryProviderLimits(archive.source).archiveBytes)
    throw new Error("Private provider archive exceeds its segment byte limit.");
  return raw;
}

function verifyAttempt(
  attempt: OrdinaryProviderArchive["attempts"][number],
  run: WinningRun,
) {
  const { source, origin } = run;
  const { sentAt, receivedAt, finishedAt, status, document } = attempt;
  if (
    !ordinaryProviderTargetAllowed(
      source,
      origin,
      attempt.target,
      attempt.method,
      attempt.requestSha256 !== ordinaryProviderDigest(""),
      attempt.yard,
    ) ||
    (attempt.missingDetail &&
      (source !== "pontiac" ||
        document !== null ||
        status !== 404 ||
        pontiacDetailId(attempt.target) === null)) ||
    (source === "pontiac" &&
      ((status === 404 && !attempt.missingDetail) ||
        (status === 200 && !document))) ||
    ((source === "pontiac" ||
      source === "tritown" ||
      vinplusPublicReceiptSource(source)) &&
      document !== null &&
      status !== 200) ||
    (source === "northwest" &&
      (attempt.method !== "GET" || (status !== null && !attempt.browser))) ||
    (source !== "northwest" && attempt.browser !== undefined) ||
    (receivedAt === null) !== (status === null) ||
    (receivedAt !== null && receivedAt < sentAt) ||
    (finishedAt !== null && (receivedAt === null || finishedAt < receivedAt)) ||
    (document !== null &&
      (receivedAt === null ||
        finishedAt === null ||
        status === null ||
        status > 299 ||
        (source === "northwest" &&
          (status !== 200 || attempt.browser?.mimeType !== "text/html")) ||
        Buffer.byteLength(document.text) !== document.bytes ||
        ordinaryProviderDigest(document.text) !== document.sha256))
  )
    throw new Error(
      "Private provider archive attempt has invalid wire or body evidence.",
    );
  if (document?.nativeUtf8) {
    const original = ordinaryProviderUtf8(
      document.text,
      document.nativeUtf8.bom,
    );
    if (
      original.length !== document.nativeUtf8.bytes ||
      ordinaryProviderDigest(original) !== document.nativeUtf8.sha256
    )
      throw new Error(
        "Private provider archive native UTF-8 evidence changed.",
      );
  } else if (
    document &&
    (run.source === "tritown" ||
      run.source === "fenix" ||
      run.source === "nvpap" ||
      run.source === "pontiac" ||
      run.source === "gopullit" ||
      run.source === "sandw" ||
      run.source === "weberbrothers" ||
      run.source === "byot" ||
      run.source === "ipullupull")
  )
    throw new Error("Private provider archive lacks native UTF-8 evidence.");
}

/** The caller supplies the accepted ordinary row, including its original and
 * winning terminal cursor strings. Gaps, forks and missing source bytes hold
 * the whole replay. This function never calls a provider. */
export function compileOrdinaryProviderArchive(
  run: WinningRun,
  segments: readonly Segment[],
) {
  const chunks = new Map<string, OrdinaryProviderArchive>();
  const limits = ordinaryProviderLimits(run.source);
  for (const segment of segments) {
    const { pathname, compressed } = segment;
    const raw = gunzipSync(compressed, {
      maxOutputLength: limits.archiveBytes,
    });
    const value = OrdinaryProviderArchive.safeParse(
      JSON.parse(raw.toString("utf8")),
    );
    if (!value.success)
      throw new Error("Private provider archive segment has an invalid shape.");
    const chunk = value.data;
    const { pagesBefore, pagesAfter } = chunk.checkpoint;
    const prefix = ordinaryProviderDirectory(
      run.source,
      run.runId,
      pagesBefore,
      pagesAfter,
    );
    const actual = prefix + ordinaryProviderDigest(raw) + "-";
    if (
      chunk.source !== run.source ||
      chunk.attempts.length > limits.attempts ||
      chunk.step.runId !== run.runId ||
      !pathname.startsWith(actual) ||
      !/^[a-f0-9-]{36}\.json\.gz$/.test(pathname.slice(actual.length))
    )
      throw new Error(
        "Private provider archive segment does not match its run, address or bytes.",
      );
    if (chunks.has(chunk.checkpoint.beforeSha256))
      throw new Error("Private provider archive has a conflicting checkpoint.");
    chunks.set(chunk.checkpoint.beforeSha256, chunk);
  }

  let pages = 0;
  let cursor = ordinaryProviderDigest(run.startCursor);
  const documents: {
    target: string;
    document: string;
    yard?: string;
    nativeUtf8?: OrdinaryProviderUtf8;
  }[] = [];
  const checkpoints: OrdinaryProviderArchive[] = [];
  while (chunks.size !== 0) {
    const chunk = chunks.get(cursor);
    if (!chunk)
      throw new Error("Private provider archive has a checkpoint gap.");
    chunks.delete(cursor);
    checkpoints.push(chunk);
    const next = chunk.checkpoint;
    if (
      next.pagesBefore !== pages ||
      (next.afterSha256 === cursor &&
        !(
          run.source === "gopullit" &&
          chunks.size === 0 &&
          next.pagesBefore === next.pagesAfter
        )) ||
      next.pagesAfter < pages
    )
      throw new Error(
        "Private provider archive has a gap or conflicting checkpoint.",
      );
    if (run.source === "nvpap")
      validateNvpapChunkDocuments(
        chunk.attempts,
        pages,
        next.pagesAfter,
        chunks.size === 0,
      );
    if (run.source === "gopullit")
      validateGopullitChunkDocuments(
        chunk.attempts,
        pages,
        next.pagesAfter,
        chunks.size === 0,
      );
    if (run.source === "tritown")
      validateTritownChunkDocuments(chunk.attempts, pages, next.pagesAfter);
    let received = 0;
    let bytes = 0;
    for (const attempt of chunk.attempts) {
      verifyAttempt(attempt, run);
      if (attempt.missingDetail) received++;
      if (attempt.document) {
        documents.push({
          target: attempt.target,
          document: attempt.document.text,
          ...(attempt.yard ? { yard: attempt.yard } : {}),
          ...(attempt.document.nativeUtf8
            ? { nativeUtf8: attempt.document.nativeUtf8 }
            : {}),
        });
        if (
          ordinaryProviderCountsPage(
            run.source,
            attempt.target,
            attempt.method,
            attempt.document.text,
          )
        )
          received++;
        bytes += attempt.document.nativeUtf8?.bytes ?? attempt.document.bytes;
      }
    }
    if (received !== next.pagesAfter - pages || bytes > limits.bodyBytes)
      throw new Error(
        "Private provider bodies do not reconcile with the winning checkpoint.",
      );
    pages = next.pagesAfter;
    cursor = next.afterSha256;
  }
  if (
    pages !== run.pages ||
    cursor !== ordinaryProviderDigest(run.terminalCursor) ||
    !pages
  )
    throw new Error(
      "Private provider archive is missing the accepted terminal checkpoint.",
    );
  if (run.source === "pontiac") validatePontiacDonorReceipts(checkpoints);
  if (run.source === "sandw") {
    const attempts = checkpoints.flatMap((checkpoint) => checkpoint.attempts);
    if (
      attempts.length !== SANDW_CENSUS_REQUESTS.length ||
      attempts.some(
        (attempt, i) =>
          attempt.target !== SANDW_CENSUS_REQUESTS[i] ||
          attempt.status !== 200 ||
          !attempt.document,
      )
    )
      throw new Error(
        "S&W archive requires its five successful owner, scope, report, closing report and owner GETs in order.",
      );
  }
  return { documents, checkpoints };
}
