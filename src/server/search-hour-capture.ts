import type { SourceSlot } from "./search-hour-blob";
import type { SearchWindowStart } from "~/lib/search-observation-period";
import { HourUnavailable } from "./search-hour-transfer";
import { SHADOW_BYTES } from "~/lib/search-shadow-batch";
import { decodeSsrHour, summarizeObservedHour } from "./search-hour-bucket";
import { projectCheckpoint } from "./search-hour-checkpoint";
import {
  buyerBounds,
  windowExpiry,
  BUYER_HOUR,
  windowEnd,
  finishLogSlice,
  projectLogPage,
  readProjectedPage,
} from "./search-hour-log";
import { type HourKind } from "./search-hour-store";

export type ProjectReaders = {
  now: () => number;
  bucket: (
    kind: HourKind,
    index: number,
    windowStart?: SearchWindowStart,
  ) => Promise<unknown>;
  logPage: (offset: number) => Promise<unknown>;
  checkpoint: () => Promise<unknown>;
};
type Stage = (name: string, read: () => Promise<string>) => Promise<string>;

// Only this process produces and authenticates the sanitized stage bytes.
const decodeStored = (value: string): unknown => JSON.parse(value);
const receiptBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

async function browserBucket(
  index: number,
  windowStart: SearchWindowStart,
  readers: ProjectReaders,
) {
  const start = windowStart + index * BUYER_HOUR;
  const { records, limits } = summarizeObservedHour(
    await readers.bucket("buyer", index, windowStart),
  );
  for (const { receivedAt, submission } of records) {
    if (
      receivedAt < start ||
      receivedAt >= start + BUYER_HOUR ||
      submission.sentAt < windowStart ||
      submission.sentAt >= windowEnd(windowStart) ||
      Math.abs(receivedAt - submission.sentAt) > 600000 ||
      receiptBytes(submission) > SHADOW_BYTES
    )
      throw Error("Invalid browser receipt time or size");
  }
  const sourcePresence = Object.values(limits).some((n) => n > 0)
    ? "recorded"
    : "no-retained-records-or-counters";
  return JSON.stringify({
    capturedAt: new Date(readers.now()).toISOString(),
    bucket: { records, limits, coverage: { sourcePresence } },
  });
}

async function logSlice(
  index: number,
  windowStart: SearchWindowStart,
  stage: Stage,
  readers: ProjectReaders,
) {
  const pages = [];
  for (let i = 0; i < 3; i++) {
    const bytes = await stage("log-" + i, async () => {
      const raw = await readers.logPage(i * 1000);
      const capturedAt = readers.now();
      return JSON.stringify({
        capturedAt,
        page: projectLogPage(raw, index, capturedAt, windowStart),
      });
    });
    const captured = readProjectedPage(bytes);
    if (pages.length && captured.capturedAt < (pages.at(-1)?.capturedAt ?? 0))
      throw new HourUnavailable(503, "log-pagination-gap");
    pages.push(captured);
    if (captured.page.lower || captured.page.rows < 1000) break;
  }
  const first = pages[0],
    last = pages.at(-1);
  if (!first || !last || last.capturedAt - first.capturedAt > 60000)
    throw new HourUnavailable(503, "log-pagination-gap");
  return finishLogSlice(
    index,
    pages.map((p) => p.page),
    last.capturedAt,
    windowStart,
  );
}

export async function captureSearchHour(
  { kind, index, windowStart }: Required<SourceSlot>,
  stage: Stage,
  readers: ProjectReaders,
) {
  const base = { version: 1, windowStart, index };
  if (kind === "ssr")
    return stage("ssr", async () => {
      const start = windowStart + index * BUYER_HOUR;
      const evidence = decodeSsrHour(
        await readers.bucket(kind, index, windowStart),
        start,
      );
      if (
        evidence.records.some(
          (r) =>
            r.receivedAt >= windowEnd(windowStart) ||
            receiptBytes(r) > SHADOW_BYTES,
        )
      )
        throw Error("Invalid server receipt time or size");
      return JSON.stringify({ ...base, ...evidence });
    });
  const redis = decodeStored(
    await stage("redis", () => browserBucket(index, windowStart, readers)),
  );
  const logs = await logSlice(index, windowStart, stage, readers);
  const source = decodeStored(
    await stage("source", async () => {
      const checkpoint = projectCheckpoint(await readers.checkpoint());
      if (
        checkpoint.capturedAt < buyerBounds(index, windowStart).eligible ||
        checkpoint.capturedAt >= windowExpiry(windowStart) ||
        checkpoint.capturedAt > readers.now()
      )
        throw Error("Checkpoint outside the eligible period");
      return JSON.stringify(checkpoint);
    }),
  );
  return JSON.stringify({ ...base, redis, logs, source });
}
