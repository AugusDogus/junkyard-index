import { isDeepStrictEqual } from "node:util";
import { Option, Schema } from "effect";
import { classifyShadowCheckpoint, ShadowCheckpoint } from "./hourly-shadow-checkpoint.ts";
import { EXPIRES, HOUR_MS, logInterval, WINDOW_END, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { LogSlice, sanitizedLog, unionLogSlices } from "./hourly-shadow-log.ts";
import { CaptureFailed } from "./private-capture.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";
import { corroborate, ShadowBucket, ShadowExport } from "./shadow-log-window.ts";

const coverage = Schema.Struct({
  sourcePresence: Schema.Literals(["recorded", "no-retained-records-or-counters"]),
});

const decodeCoverage = Schema.decodeUnknownOption(coverage, { onExcessProperty: "error" });

const sourceAbsent = (bucket: typeof ShadowBucket.Type) =>
  isDeepStrictEqual(bucket.coverage, { sourcePresence: "no-retained-records-or-counters" });

const receipt = Schema.Struct({
  version: Schema.Literal(1),
  windowStart: Schema.Literal(WINDOW_START),
  index: Schema.Natural.check(Schema.isLessThanOrEqualTo(47)),
  redis: Schema.Struct({ capturedAt: Schema.String, bucket: ShadowBucket }),
  logs: LogSlice,
  source: ShadowCheckpoint,
});

export type BuyerHour = typeof receipt.Type;

const decodeReceipt = Schema.decodeUnknownOption(receipt, { onExcessProperty: "error" });
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

function sameProjectedBody(original: string, projection: string) {
  if (original === projection) return true;
  const left = decodeJson(original);
  const right = decodeJson(projection);

  // Both producers compact their JSON. Re-encoding also detects duplicate keys,
  // including values that a JSON parser would silently discard.
  return (
    Option.isSome(left) &&
    Option.isSome(right) &&
    JSON.stringify(left.value) === original &&
    isDeepStrictEqual(left.value, right.value)
  );
}

function projectedLog(row: typeof ArchivedLog.Type) {
  const projected = sanitizedLog(row);

  return (
    /^[a-f0-9]{64}$/u.test(row.signature) &&
    row.method === projected.method &&
    row.status === projected.status &&
    row.pathname === projected.pathname &&
    row.observedSubqueryCount === projected.observedSubqueryCount &&
    row.requestExhaustiveNbHits === projected.requestExhaustiveNbHits &&
    row.requestHitCount === projected.requestHitCount &&
    sameProjectedBody(row.requestBody, projected.requestBody) &&
    sameProjectedBody(row.responseBody, projected.responseBody)
  );
}

function validArchive(slice: BuyerHour["logs"], index: number) {
  const { from, to } = logInterval(index);
  const maxRows = 1000 * slice.physicalPages;

  if (
    slice.from !== new Date(from).toISOString() ||
    slice.to !== new Date(to).toISOString() ||
    slice.physicalPages < 1 ||
    slice.physicalPages > 3 ||
    slice.archivedRows < maxRows - 1000 ||
    slice.archivedRows > maxRows ||
    slice.logs.length > slice.archivedRows ||
    (slice.lowerBracket === null &&
      slice.upperBracket === null &&
      slice.logs.length !== slice.archivedRows) ||
    slice.pageLimitReached !== (slice.archivedRows === 3000 && slice.lowerBracket === null)
  )
    return false;

  let lower = 0,
    upper = 0;

  const captured = Date.parse(slice.capturedAt);

  for (const row of slice.logs) {
    const t = Date.parse(row.timestamp);
    const iso = new Date(t).toISOString();

    if (
      (row.timestamp !== iso && row.timestamp !== iso.replace(".000Z", "Z")) ||
      t > captured ||
      !projectedLog(row)
    )
      return false;

    if (t < from) {
      if (row.timestamp !== slice.lowerBracket) return false;
      lower++;
    } else if (t >= to) {
      if (row.timestamp !== slice.upperBracket) return false;
      upper++;
    }
  }

  return (
    lower === Number(slice.lowerBracket !== null) && upper === Number(slice.upperBracket !== null)
  );
}

function validRecords(bucket: BuyerHour["redis"]["bucket"], index: number) {
  const start = WINDOW_START + index * HOUR_MS;

  if (
    Option.isNone(decodeCoverage(bucket.coverage)) ||
    (sourceAbsent(bucket) && Object.values(bucket.limits).some((count) => count !== 0))
  )
    return false;

  return bucket.records.every(({ receivedAt, submission }) => {
    if (
      receivedAt < start ||
      receivedAt >= start + HOUR_MS ||
      submission.sentAt < WINDOW_START ||
      submission.sentAt >= WINDOW_END ||
      Math.abs(receivedAt - submission.sentAt) > 600_000 ||
      Buffer.byteLength(JSON.stringify(submission)) > 8192
    )
      return false;

    return (
      submission.kind !== "paired" ||
      submission.pages.every((p) => {
        const mount = p.mounted;

        return (
          p.effectivePage <= 10_000 &&
          p.total <= 100_000_000 &&
          (!mount ||
            ((mount.visibleLimit === null || p.effectivePage === 0) &&
              mount.positions.length > 0 &&
              mount.positions.every(
                (slot, i, positions) =>
                  slot < Math.min(p.orderedVins.length, mount.visibleLimit ?? 1000) &&
                  (i === 0 || slot > (positions[i - 1] ?? slot)),
              )))
        );
      })
    );
  });
}

function captureTime(value: string, eligible: number) {
  const t = Date.parse(value);

  return t >= eligible && t < EXPIRES && value === new Date(t).toISOString();
}

export function validateBuyer(
  value: Parameters<typeof decodeReceipt>[0],
  index: number,
): BuyerHour {
  const decoded = decodeReceipt(value);

  if (Option.isNone(decoded) || decoded.value.index !== index)
    throw new CaptureFailed({
      message: "Buyer receipt has an invalid envelope for the requested hour.",
    });
  const hour = decoded.value;
  const eligible = WINDOW_START + (index + 1) * HOUR_MS + 720_000;

  if (
    !captureTime(hour.redis.capturedAt, eligible) ||
    !captureTime(hour.logs.capturedAt, eligible) ||
    hour.source.capturedAt < eligible ||
    hour.source.capturedAt >= EXPIRES
  )
    throw new CaptureFailed({
      message: "Buyer receipt contains a capture outside the eligible interval.",
    });

  if (!validRecords(hour.redis.bucket, index))
    throw new CaptureFailed({ message: "Buyer receipt contains invalid collector evidence." });

  if (!validArchive(hour.logs, index))
    throw new CaptureFailed({
      message: "Buyer receipt contains invalid projected archive evidence.",
    });
  const classified = classifyShadowCheckpoint(hour.source);

  if (
    classified.projection !== hour.source.projection ||
    !isDeepStrictEqual(classified.visibility, hour.source.visibility) ||
    (hour.source.liveGeneration !== null && hour.source.liveGeneration.status !== "live") ||
    hour.source.inFlightGeneration?.status === "live" ||
    hour.source.sourceSamples.some(
      (s) => (s.examined === 0 || s.examined === 65) && s.publishedAt !== null,
    )
  )
    throw new CaptureFailed({
      message: "Buyer receipt contains contradictory source checkpoint evidence.",
    });

  return hour;
}

export function evaluateBuyer(hours: readonly BuyerHour[]) {
  if (hours.length !== 48 || new Set(hours.map((h) => h.index)).size !== 48)
    throw new CaptureFailed({
      message: "Buyer evaluation requires exactly one receipt per hour for all 48 hours.",
    });
  const ordered = hours.map((h) => validateBuyer(h, h.index)).sort((a, b) => a.index - b.index);

  const window = Schema.decodeUnknownSync(ShadowExport)({
    version: 1,
    start: WINDOW_START,
    end: WINDOW_END,
    summary: { collectedHours: ordered.map((hour) => hour.index) },
    hours: ordered.map((hour) => hour.redis.bucket),
  });

  const logs = unionLogSlices(ordered.map((h) => h.logs));
  const judged = corroborate(window, logs);

  const archiveGapHours = ordered.flatMap(({ index, logs: slice }) =>
    slice.pageLimitReached || slice.lowerBracket === null || slice.upperBracket === null
      ? [index]
      : [],
  );

  const absentSourceHours = ordered.flatMap(({ index, redis }) =>
    sourceAbsent(redis.bucket) ? [index] : [],
  );

  const s = judged.summary;

  if (!Number.isSafeInteger(s.collectorRefusals))
    throw new CaptureFailed({ message: "Buyer refusal count exceeds the safe integer range." });

  return {
    hours: ordered.length,
    archiveGapHours,
    absentSourceHours,
    completeBatches: s.completeBatches,
    completePages: s.completePages,
    completeNonemptyPages: s.completeNonemptyPages,
    daysWithNonemptyCorroboration: s.daysWithNonemptyCorroboration,
    ambiguousBatches: s.ambiguousBatches,
    unmatchedBatches: s.unmatchedBatches,
    truncatedOrInsufficientBatches: s.truncatedOrInsufficientBatches,
    omittedTrustedPages: s.omittedTrustedPages,
    unobservedPanelBatches: s.unobservedPanelBatches,
    unscopedArchiveBatches: s.unscopedArchiveBatches,
    collectorRefusals: s.collectorRefusals,
    incompleteSubmissionsOrPages: s.incompleteSubmissionsOrPages,
    recordedBackendEvidenceSufficient: Number(
      !archiveGapHours.length && !absentSourceHours.length && s.recordedBackendEvidenceSufficient,
    ),
    candidate: {
      status: "unknown",
      missingCandidateEvidence: s.completePages,
      stableReplays: 0,
    },
    gatedDays: 0,
  };
}
