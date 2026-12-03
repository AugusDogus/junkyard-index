import { createHash } from "node:crypto";
import { z } from "zod";
import {
  KILLEEN_PATH,
  matchesKilleenPublication,
  type KilleenDocument,
} from "~/lib/killeen-slice";
import { INVENTORY_STALE_AFTER_HOURS } from "~/lib/inventory-staleness";
import type { readKilleenPublication } from "./killeen-publication";
import release from "./killeen-slice-release.json";

const dayMs = 86_400_000;
const staleMs = INVENTORY_STALE_AFTER_HOURS * 3_600_000;
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{64}$/);

export const nativeDocumentProof = z
  .object({
    version: z.literal(1),
    canonical: z.string(),
    source: z.literal("vinplus"),
    yard: z.literal("killeen"),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    runId: z.string().uuid(),
    closureSha256: sha,
    sourceStartedAt: timestamp,
    checkedAt: timestamp,
    sourcePublishedAt: timestamp,
    committedAt: timestamp,
    directoryCommittedAt: timestamp,
    yardPublishedAt: timestamp,
    accepted: count,
    observed: count,
    yardCount: count,
    yardObserved: count,
    summaryHash: z.string().regex(/^\d+:[a-z0-9]+$/),
    nearbySha256: sha,
    lastArrivalAt: timestamp.nullable(),
    weeklyArrivals: count.nullable(),
    renderedAt: timestamp,
    validUntil: timestamp,
    shellSha256: sha,
    bodySha256: sha,
  })
  .strict();

export type NativeKilleenProof = z.infer<typeof nativeDocumentProof>;
export type LegacyKilleenPublication = Awaited<
  ReturnType<typeof readKilleenPublication>
>;

export const killeenSha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function killeenCanonical(page: KilleenDocument["page"]) {
  return page === "first" ? KILLEEN_PATH : `${KILLEEN_PATH}/page/2`;
}

export function sameKilleenGeneration(
  a: NativeKilleenProof,
  b: NativeKilleenProof,
) {
  return (
    a.runId === b.runId &&
    a.day === b.day &&
    a.closureSha256 === b.closureSha256 &&
    a.committedAt === b.committedAt &&
    a.directoryCommittedAt === b.directoryCommittedAt &&
    a.observed === b.observed &&
    a.yardObserved === b.yardObserved &&
    a.nearbySha256 === b.nearbySha256 &&
    a.weeklyArrivals === b.weeklyArrivals &&
    a.shellSha256 === b.shellSha256
  );
}
export function parseNativeDocumentProof(header: string | null) {
  if (!header || header.length > 2048 || !/^[\w-]+$/.test(header)) return null;
  const bytes = Buffer.from(header, "base64url");
  if (bytes.toString("base64url") !== header) return null;
  try {
    const decoded = nativeDocumentProof.safeParse(
      JSON.parse(bytes.toString("utf8")),
    );
    return decoded.success ? decoded.data : null;
  } catch {
    return null;
  }
}

// The scheduled VinPlus publisher derives this UUID from the accepted ordinary
// run. The clocks also bind the source and yard to the same publication.
function nativeRunId(legacyRunId: string) {
  const hash = killeenSha256("vinplus-ordinary-v1/" + legacyRunId);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function isAcceptedBackfill(proof: NativeKilleenProof, now: number) {
  return (
    proof.runId === release.native.runId &&
    proof.closureSha256 === release.native.receiptSha256 &&
    proof.committedAt === release.native.acceptedAt &&
    proof.sourcePublishedAt === release.legacy.sourcePublishedAt &&
    now < release.arrivalWindowEndsAt
  );
}

export function matchesNativeKilleenPublication(
  proof: NativeKilleenProof,
  latest: LegacyKilleenPublication,
  page: KilleenDocument["page"],
  now: number,
) {
  if (!latest) return false;
  const ordinary = latest.ordinaryRun;
  return (
    proof.canonical === killeenCanonical(page) &&
    (proof.runId === nativeRunId(ordinary.runId) ||
      isAcceptedBackfill(proof, now)) &&
    ordinary.sourceStatus === "success" &&
    (ordinary.inventoryOutcome === "published" ||
      ordinary.inventoryOutcome === "published_degraded") &&
    proof.sourceStartedAt === ordinary.startedAt &&
    proof.day === new Date(ordinary.startedAt).toISOString().slice(0, 10) &&
    proof.checkedAt === ordinary.commitStartedAt &&
    proof.accepted === ordinary.count &&
    proof.lastArrivalAt === latest.lastArrivalAt &&
    proof.yardCount > 0 &&
    proof.yardCount <= proof.accepted &&
    proof.accepted <= proof.observed &&
    proof.yardCount <= proof.yardObserved &&
    proof.yardObserved <= proof.observed &&
    proof.sourceStartedAt <= proof.checkedAt &&
    proof.yardPublishedAt === proof.checkedAt &&
    proof.checkedAt <= proof.sourcePublishedAt &&
    proof.sourcePublishedAt <= proof.committedAt &&
    proof.committedAt <= proof.directoryCommittedAt &&
    proof.directoryCommittedAt <= proof.renderedAt &&
    proof.renderedAt <= now &&
    proof.validUntil <= proof.checkedAt + staleMs + 1 &&
    (proof.lastArrivalAt === null ||
      proof.lastArrivalAt + 7 * dayMs < proof.renderedAt ||
      proof.validUntil <= proof.lastArrivalAt + 7 * dayMs + 1) &&
    matchesKilleenPublication(
      {
        count: proof.yardCount,
        yardPublishedAt: proof.yardPublishedAt,
        sourcePublishedAt: proof.sourcePublishedAt,
        checkedAt: proof.checkedAt,
        summaryHash: proof.summaryHash,
      },
      latest,
      now,
      proof.validUntil,
    )
  );
}
