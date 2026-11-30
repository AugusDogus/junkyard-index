import { z } from "zod/v4";
import { ShadowSubmission, SHADOW_BYTES } from "~/lib/search-shadow-batch";
import { SsrReceipt } from "~/server/search-ssr-receipt";
import { SourceCheckpoint } from "./checkpoint";
import { compactJson, LogSlice } from "./logs";

export const WINDOW_START = 1796083200000;
export const HOUR = 3_600_000;
export const WINDOW_END = WINDOW_START + 48 * HOUR;
export const WRITE_END = WINDOW_END + 72 * HOUR;
export const AUDIT_END = Date.UTC(2026, 11, 10);
export const PREFIX = "/api/internal/rewrite/receipts/v1/" + WINDOW_START + "/";
export const blobPrefix = "rewrite-observations/v1/" + WINDOW_START + "/";
export const statusKey = (key: string) =>
  "junkyard-index:rewrite:receipt:v1:" + WINDOW_START + ":" + key;
export const DIGEST = /^[0-9a-f]{64}$/;
type Series = "buyer" | "ssr";
export type Receipt =
  | { kind: Series; index: number }
  | { kind: "final"; series: Series }
  | { kind: "smoke" };

export function receiptAt(path: string): Receipt | null {
  if (!path.startsWith(PREFIX)) return null;
  const suffix = path.slice(PREFIX.length);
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

export function acceptsWrite(receipt: Receipt, now: number) {
  if (receipt.kind === "smoke")
    return now >= Date.UTC(2026, 10, 30) && now < WINDOW_START + HOUR + 720000;
  if (now >= WRITE_END) return false;
  if (receipt.kind !== "buyer") return now >= WINDOW_END;
  return now >= WINDOW_START + (receipt.index + 1) * HOUR + 720000;
}

const count = z.number().int().nonnegative();
const common = { version: z.literal(1), windowStart: z.literal(WINDOW_START) };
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
): Validated | null {
  const body = compactJson(text);
  if (receipt.kind === "smoke")
    return smoke.safeParse(body).success ? hour : null;
  if (receipt.kind === "final") {
    const result = final.safeParse(body);
    return result.success && result.data.kind === receipt.series
      ? { kind: "final", digests: result.data.hourSha256 }
      : null;
  }
  const from = WINDOW_START + HOUR * receipt.index;
  const to = from + HOUR;
  if (receipt.kind === "ssr") {
    const r = ssr.safeParse(body);
    return r.success &&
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
  return validatedBuyerHour(receipt.index, body, now) ? hour : null;
}

export function validatedBuyerHour(index: number, body: unknown, now: number) {
  const from = WINDOW_START + HOUR * index;
  const to = from + HOUR;
  const r = buyer.safeParse(body);
  if (!r.success || r.data.index !== index) return null;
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
    captured.some((t) => t < to || t >= WRITE_END || t > now) ||
    Date.parse(logs.from) !== from - 601000 ||
    Date.parse(logs.to) !== to + 601000
  )
    return null;
  return records.every(
    ({ receivedAt, submission }) =>
      receivedAt >= from &&
      receivedAt < to &&
      submission.sentAt >= WINDOW_START &&
      submission.sentAt < WINDOW_END &&
      Math.abs(receivedAt - submission.sentAt) <= 600000 &&
      Buffer.byteLength(JSON.stringify(submission)) <= SHADOW_BYTES,
  )
    ? r.data
    : null;
}
