import { z } from "zod/v4";
import { ShadowSubmission, SHADOW_BYTES } from "~/lib/search-shadow-batch";
import { SsrReceipt } from "~/server/search-ssr-receipt";
import { SourceCheckpoint } from "./checkpoint";
import { compactJson, LogSlice } from "./logs";

import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";
import { HOUR, receiptWindow, windowStartSchema } from "./window";

export { HOUR };
// The original archive commands remain pinned to the first window.
export const WINDOW_START = FIRST_SEARCH_WINDOW;
export const {
  end: WINDOW_END,
  writeEnd: WRITE_END,
  auditEnd: AUDIT_END,
  receiptPrefix: PREFIX,
  blobPrefix,
  statusKey,
} = receiptWindow(WINDOW_START);
export const DIGEST = /^[0-9a-f]{64}$/;
type Series = "buyer" | "ssr";
export type Receipt =
  | { kind: Series; index: number }
  | { kind: "final"; series: Series }
  | { kind: "smoke" };

export function receiptAt(
  path: string,
  start: SearchWindowStart = WINDOW_START,
): Receipt | null {
  const { receiptPrefix } = receiptWindow(start);
  if (!path.startsWith(receiptPrefix)) return null;
  const suffix = path.slice(receiptPrefix.length);
  if (suffix === "smoke.json") return { kind: "smoke" };
  if (suffix === "buyer-final.json") return { kind: "final", series: "buyer" };
  if (suffix === "ssr-final.json") return { kind: "final", series: "ssr" };
  const matched = /^(buyer|ssr)\/([0-3]\d|4[0-7])\.json$/.exec(suffix);
  if (!matched || (matched[1] !== "buyer" && matched[1] !== "ssr")) return null;
  return { kind: matched[1], index: Number(matched[2]) };
}

export function filename(receipt: Receipt) {
  if (receipt.kind === "final") return receipt.series + "-final.json";
  if (receipt.kind === "smoke") return "smoke.json";
  return receipt.kind + "/" + String(receipt.index).padStart(2, "0") + ".json";
}

export function byteLimit(receipt: Receipt) {
  if (receipt.kind === "smoke") return 256;
  if (receipt.kind === "final") return 4096;
  return receipt.kind === "ssr" ? 540672 : 3 * 1024 * 1024;
}

export function acceptsWrite(
  receipt: Receipt,
  now: number,
  start: SearchWindowStart = WINDOW_START,
) {
  const { end, writeEnd } = receiptWindow(start);
  if (receipt.kind === "smoke")
    return now >= start - 24 * HOUR && now < start + HOUR + 720000;
  if (now >= writeEnd) return false;
  if (receipt.kind !== "buyer") return now >= end;
  return now >= start + (receipt.index + 1) * HOUR + 720000;
}

const count = z.number().int().nonnegative();
const common = { version: z.literal(1), windowStart: windowStartSchema };
const digest = z.string().regex(DIGEST);
const final = z.strictObject({
  ...common,
  kind: z.enum(["buyer", "ssr"]),
  hours: z.literal(48),
  gateDays: z.literal(0),
  hourSha256: z.array(digest).length(48),
});
const smoke = z.strictObject({
  ...common,
  kind: z.literal("receipt-sink-smoke"),
  probe: z.enum(["first", "conflict"]),
});
const ssr = z.strictObject({
  ...common,
  index: count.max(47),
  from: count,
  capacity: count,
  records: z.array(SsrReceipt).max(64),
});
const record = z.strictObject({
  provenance: z.literal("browser-reported"),
  receivedAt: count,
  submission: ShadowSubmission,
});
const bucket = z.strictObject({
  limits: z.strictObject({
    batch: count.max(64),
    clock: count,
    capacity: count,
    invalid: count,
    oversized: count,
  }),
  coverage: z.strictObject({
    sourcePresence: z.enum(["recorded", "no-retained-records-or-counters"]),
  }),
  records: z.array(record).max(64),
});
const buyer = z.strictObject({
  ...common,
  index: count.max(47),
  redis: z.strictObject({ capturedAt: z.iso.datetime(), bucket }),
  logs: LogSlice,
  source: SourceCheckpoint,
});
type Validated =
  | { kind: "hour" }
  | { kind: "final"; digests: readonly string[] };
const hour = { kind: "hour" } as const;

export function validateReceipt(
  receipt: Receipt,
  text: string,
  now: number,
  start: SearchWindowStart = WINDOW_START,
): Validated | null {
  const body = compactJson(text);
  if (receipt.kind === "smoke") {
    const result = smoke.safeParse(body);
    return result.success && result.data.windowStart === start ? hour : null;
  }
  if (receipt.kind === "final") {
    const result = final.safeParse(body);
    return result.success &&
      result.data.windowStart === start &&
      result.data.kind === receipt.series
      ? { kind: "final", digests: result.data.hourSha256 }
      : null;
  }
  const from = start + HOUR * receipt.index;
  const to = from + HOUR;
  if (receipt.kind === "ssr") {
    const r = ssr.safeParse(body);
    return r.success &&
      r.data.windowStart === start &&
      r.data.index === receipt.index &&
      r.data.from === from &&
      r.data.records.every(
        (entry) =>
          entry.sentAt >= from &&
          entry.sentAt < to &&
          Buffer.byteLength(JSON.stringify(entry)) <= SHADOW_BYTES,
      )
      ? hour
      : null;
  }
  return validatedBuyerHour(receipt.index, body, now, start) ? hour : null;
}

export function validatedBuyerHour(
  index: number,
  body: unknown,
  now: number,
  start: SearchWindowStart = WINDOW_START,
) {
  const { end, writeEnd } = receiptWindow(start);
  const from = start + HOUR * index;
  const to = from + HOUR;
  const r = buyer.safeParse(body);
  if (!r.success || r.data.windowStart !== start || r.data.index !== index)
    return null;
  const { redis, source, logs } = r.data;
  const { limits, records } = redis.bucket;
  if (
    limits.batch !== records.length ||
    (redis.bucket.coverage.sourcePresence ===
      "no-retained-records-or-counters" &&
      Object.values(limits).some((n) => n !== 0))
  )
    return null;
  const captured = [
    Date.parse(redis.capturedAt),
    source.capturedAt,
    Date.parse(logs.capturedAt),
  ];
  if (
    captured.some((t) => t < to || t >= writeEnd || t > now) ||
    Date.parse(logs.from) !== from - 601000 ||
    Date.parse(logs.to) !== to + 601000
  )
    return null;
  return records.every(
    ({ receivedAt, submission }) =>
      receivedAt >= from &&
      receivedAt < to &&
      submission.sentAt >= start &&
      submission.sentAt < end &&
      Math.abs(receivedAt - submission.sentAt) <= 600000 &&
      Buffer.byteLength(JSON.stringify(submission)) <= SHADOW_BYTES,
  )
    ? r.data
    : null;
}
