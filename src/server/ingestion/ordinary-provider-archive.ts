import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod/v4";
import { citymotorsCatalogPage } from "./citymotors-yard-metadata";

export const MAX_ORDINARY_PROVIDER_ATTEMPTS = 64;
export const MAX_ORDINARY_PROVIDER_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ORDINARY_PROVIDER_ARCHIVE_BYTES = 24 * 1024 * 1024;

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
        redirectTarget: z.url().optional(),
        document: z
          .strictObject({
            text: z.string().max(MAX_ORDINARY_PROVIDER_BODY_BYTES),
            bytes: count.max(MAX_ORDINARY_PROVIDER_BODY_BYTES),
            sha256: digest,
          })
          .nullable(),
      }),
    )
    .max(MAX_ORDINARY_PROVIDER_ATTEMPTS),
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
  if (raw.length > MAX_ORDINARY_PROVIDER_ARCHIVE_BYTES)
    throw new Error("Private provider archive exceeds its segment byte limit.");
  return raw;
}

export const isOrdinaryBrowserReceiptSource = (source: string) =>
  source === "northwest" || source === "citymotors" || source === "six03";

export function isOrdinaryReceiptTarget(
  target: string,
  origin: string,
  source: string,
) {
  const url = URL.parse(target);
  return (
    url?.href === target &&
    url.origin === origin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (!url.search ||
      (source === "citymotors" && citymotorsCatalogPage(target) !== null))
  );
}

function verifyAttempt(
  attempt: OrdinaryProviderArchive["attempts"][number],
  origin: string,
  source: string,
) {
  const { sentAt, receivedAt, finishedAt, status, document, redirectTarget } =
    attempt;
  const browserSource = isOrdinaryBrowserReceiptSource(source);
  const slashRedirect =
    source === "denton" &&
    attempt.method === "GET" &&
    status === 301 &&
    !attempt.target.endsWith("/") &&
    redirectTarget === attempt.target + "/" &&
    document !== null;
  if (
    !isOrdinaryReceiptTarget(attempt.target, origin, source) ||
    (browserSource &&
      (attempt.method !== "GET" || (status !== null && !attempt.browser))) ||
    (!browserSource && attempt.browser !== undefined) ||
    (redirectTarget !== undefined && !slashRedirect) ||
    (receivedAt === null) !== (status === null) ||
    (receivedAt !== null && receivedAt < sentAt) ||
    (finishedAt !== null && (receivedAt === null || finishedAt < receivedAt)) ||
    (document !== null &&
      (receivedAt === null ||
        finishedAt === null ||
        status === null ||
        (!slashRedirect && (status > 299 || document.bytes === 0)) ||
        (browserSource &&
          (status !== 200 || attempt.browser?.mimeType !== "text/html")) ||
        Buffer.byteLength(document.text) !== document.bytes ||
        ordinaryProviderDigest(document.text) !== document.sha256))
  )
    throw new Error(
      "Private provider archive attempt has invalid wire or body evidence.",
    );
}

/** The caller supplies the accepted ordinary row, including its original and
 * winning terminal cursor strings. Gaps, forks and missing source bytes hold
 * the whole replay. This function never calls a provider. */
export function compileOrdinaryProviderArchive(
  run: WinningRun,
  segments: readonly Segment[],
) {
  const chunks = new Map<string, OrdinaryProviderArchive>();
  for (const segment of segments) {
    const { pathname, compressed } = segment;
    const raw = gunzipSync(compressed, {
      maxOutputLength: MAX_ORDINARY_PROVIDER_ARCHIVE_BYTES,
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
  const documents: { target: string; document: string }[] = [];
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
      next.afterSha256 === cursor ||
      next.pagesAfter < pages
    )
      throw new Error(
        "Private provider archive has a gap or conflicting checkpoint.",
      );
    let received = 0;
    let bytes = 0;
    for (const attempt of chunk.attempts) {
      verifyAttempt(attempt, run.origin, run.source);
      if (attempt.document) {
        documents.push({
          target: attempt.target,
          document: attempt.document.text,
        });
        received++;
        bytes += attempt.document.bytes;
      }
    }
    if (
      received !== next.pagesAfter - pages ||
      bytes > MAX_ORDINARY_PROVIDER_BODY_BYTES
    )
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
  return { documents, checkpoints };
}
