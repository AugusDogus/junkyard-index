import { z } from "zod/v4";
import { compactJson } from "../rewrite-receipts/logs";
import { DIGEST, HOUR, validatedBuyerHour } from "../rewrite-receipts/receipt";
import { windowStartSchema } from "../rewrite-receipts/window";
import type { SearchWindowStart } from "~/lib/search-observation-period";
import { sha256 } from "../rewrite-receipts/storage";
import { replySchema, uuid } from "./stage";
import { num } from "./ledger";

export const SUPPLEMENT_BYTES = 3584 * 1024;
export const supplementPath = (index: number) =>
  "candidate/" + num(index) + ".json";
const natural = z.int().nonnegative();
const sha = z.string().regex(DIGEST);
const index = natural.max(47);
const slot = natural.max(15);
const position = {
  record: natural.max(63),
  ordinal: natural.max(63),
  logRow: natural,
};
const checkpoint = z.strictObject({
  revision: sha,
  acceptedDays: natural,
  latestCommitMs: natural.nullable(),
});
const reason = z.enum([
  "replica-sort",
  "hidden-page-above-worker-limit",
  "unrepresentable-service-filter",
  "unsupported-effective-parameters",
  "independent-scan-budget",
  "worker-request-budget",
  "worker-unavailable",
  "snapshot-or-budget-unavailable",
]);
const comparison = z.strictObject({
  ...position,
  elapsedMs: natural,
  observedCount: natural,
  candidateCount: natural,
  observedPrecision: z.enum(["exact", "estimated", "unknown"]),
  slot,
  orderedPageMatches: z.boolean(),
  missingFromPage: natural,
  extraOnPage: natural,
  independent: z.strictObject({
    n: natural,
    missing: natural,
    unexpected: natural,
    sha256: sha,
  }),
  workerMatchesSqlPage: z.boolean(),
  workerReturnedExcluded: natural,
  currentEligibilityAgrees: z.boolean(),
});
const measured = z.strictObject({
  slot,
  requestSha256: sha,
  receiptSha256: sha,
  challenge: sha,
  startedAt: natural,
  finishedAt: natural,
  elapsedMs: natural,
  result: replySchema.shape.result.extend({
    hits: z
      .array(replySchema.shape.result.shape.hits.element.strict())
      .max(1000),
  }),
});
const witness = z.strictObject({
  version: z.literal(1),
  windowStart: windowStartSchema,
  index,
  buyerSha256: sha,
  workerVersion: z.string().regex(uuid),
  archivedAt: natural,
  startedAt: natural,
  finishedAt: natural,
  delayFromHourCloseMs: natural,
  crossedNextHourClose: z.boolean(),
  readerSurface: z
    .strictObject({
      scoped: z.literal(true),
      temporaryObjects: z.boolean(),
      largeObjectCreation: z.boolean(),
      notification: z.boolean(),
    })
    .nullable(),
  measured: z.array(measured).max(16),
  candidate: z.strictObject({
    hourIndex: index,
    matchedPages: natural,
    unmatchedOrPartialPages: natural,
    scanLimit: z.literal(2),
    workerRequestLimit: z.literal(16),
    grantIdentity: z.literal("unverified"),
    observedInventoryGeneration: z.literal("unverified"),
    gatedDays: z.literal(0),
    status: z.enum([
      "no-supported-replay",
      "candidate-unavailable",
      "candidate-checkpoint-stable",
      "candidate-checkpoint-changed",
    ]),
    before: checkpoint.nullable(),
    after: checkpoint.nullable(),
    comparisons: z.array(comparison).max(4096),
    unavailable: z.array(z.strictObject({ ...position, reason })).max(4096),
  }),
});

export function parseSupplement(
  text: string,
  hour: number,
  start: SearchWindowStart,
) {
  const parsed = witness.safeParse(compactJson(text));
  if (!parsed.success) return null;
  const r = parsed.data;
  return r.windowStart === start &&
    r.index === hour &&
    r.candidate.hourIndex === hour
    ? r
    : null;
}

export function confirmSupplement(
  r: z.infer<typeof witness>,
  buyer: Uint8Array,
  slots: readonly (string | null)[],
  workerVersion: string,
  now: number,
  admitted: boolean,
) {
  if (
    sha256(buyer) !== r.buyerSha256 ||
    r.workerVersion !== workerVersion ||
    (r.measured.length > 0 && !admitted)
  )
    return false;
  const source = validatedBuyerHour(
    r.index,
    compactJson(new TextDecoder("utf-8", { fatal: true }).decode(buyer)),
    now,
    r.windowStart,
  );
  if (!source) return false;
  const closed = r.windowStart + (r.index + 1) * HOUR;
  if (
    r.archivedAt !==
      Math.max(
        Date.parse(source.redis.capturedAt),
        Date.parse(source.logs.capturedAt),
        source.source.capturedAt,
      ) ||
    r.startedAt < r.archivedAt ||
    r.finishedAt < r.startedAt ||
    r.finishedAt > now ||
    r.delayFromHourCloseMs !== r.startedAt - closed ||
    r.crossedNextHourClose !== r.finishedAt >= closed + HOUR
  )
    return false;
  const seen = new Set<number>();
  for (const m of r.measured) {
    const receipt = JSON.stringify({
      version: r.version,
      windowStart: r.windowStart,
      index: r.index,
      buyerSha256: r.buyerSha256,
      slot: m.slot,
      challenge: m.challenge,
      requestSha256: m.requestSha256,
      workerVersion: r.workerVersion,
      startedAt: m.startedAt,
      finishedAt: m.finishedAt,
      result: m.result,
    });
    if (
      seen.has(m.slot) ||
      !r.readerSurface ||
      slots[m.slot] !== m.receiptSha256 ||
      sha256(receipt) !== m.receiptSha256 ||
      m.elapsedMs !== m.result.elapsedMs ||
      m.finishedAt < m.startedAt ||
      m.startedAt < r.startedAt ||
      m.finishedAt > r.finishedAt
    )
      return false;
    seen.add(m.slot);
  }
  return r.candidate.comparisons.every((row) => seen.has(row.slot));
}
