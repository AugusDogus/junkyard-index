import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
  readRedisBucket,
  readLogSlice,
  logInterval,
  WINDOW_START,
  WINDOW_END,
  HOUR_MS,
  EXPIRES,
} from "./hourly-shadow-inputs.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { LogSlice, unionLogSlices } from "./hourly-shadow-log.ts";
import { ShadowBucket, ShadowExport, corroborate } from "./shadow-log-window.ts";
import { readShadowCheckpoint, ShadowCheckpoint } from "./hourly-shadow-checkpoint.ts";
import { HourlyReport, finalCandidateEvidence } from "./hourly-shadow-verdict.ts";
import { compareHourlyCandidates } from "./hourly-shadow-candidate.ts";

const digest = (data: string) => createHash("sha256").update(data).digest("hex");

const fileDigest = (path: string) =>
  Effect.tryPromise({
    try: async () => digest(await Bun.file(path).text()),
    catch: () => new CaptureFailed({ message: "Could not hash " + path }),
  });

const fail = (message: string) => new CaptureFailed({ message });
const receipt = Schema.Struct({ capturedAt: Schema.String, bucket: ShadowBucket });

const capturePath = (directory: string, index: number, kind: string) =>
  join(directory, String(index).padStart(2, "0") + "-" + kind + ".json");

const exists = (file: string) =>
  Effect.tryPromise({
    try: () => Bun.file(file).exists(),
    catch: () => fail("Could not inspect the private capture directory."),
  });

function read<S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) {
  return Effect.gen(function* () {
    const value = yield* Effect.tryPromise({
      try: () => Bun.file(path).text(),
      catch: () => fail("Could not read " + path + ". Restore the matching window receipt."),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(() => fail("Invalid private evidence in " + path)),
    );
  });
}

function store<S extends Schema.ConstraintDecoder<unknown>, E, R>(
  path: string,
  schema: S,
  source: Effect.Effect<S["Type"], E, R>,
) {
  return Effect.gen(function* () {
    if (yield* exists(path)) return yield* read(path, schema);
    const value = yield* source;
    yield* publishCapture(path, JSON.stringify(value));

    return value;
  });
}

const blankHour = {
  limits: { batch: 0, clock: 0, invalid: 0, capacity: 0, oversized: 0 },
  records: [],
  coverage: {},
};

export function makeShadowWindow(buckets: ReadonlyMap<number, typeof ShadowBucket.Type>) {
  return Schema.decodeUnknownEffect(ShadowExport)({
    version: 1,
    start: WINDOW_START,
    end: WINDOW_END,
    summary: { collectedHours: [...buckets.keys()] },
    hours: Array.from({ length: 48 }, (_, n) => buckets.get(n) ?? blankHour),
  });
}

export function dueHours(now: number, done: ReadonlySet<number>) {
  if (now >= EXPIRES) return [];
  // Leave room for the log bracket beyond the last receiver timestamp.
  const count = Math.min(48, Math.max(0, Math.floor((now - WINDOW_START - 12 * 60000) / HOUR_MS)));
  const open = Array.from({ length: count }, (_, n) => n).filter((n) => !done.has(n));

  const latest = open.at(-1),
    oldest = open[0];

  if (latest === undefined || oldest === undefined) return [];

  return latest === oldest ? [latest] : [latest, oldest];
}

function captureHour(directory: string, index: number) {
  return Effect.gen(function* () {
    const bucket = yield* store(
      capturePath(directory, index, "redis"),
      receipt,
      readRedisBucket(index),
    );

    const slice = yield* store(
      capturePath(directory, index, "logs"),
      LogSlice,
      readLogSlice(index),
    );

    yield* store(
      capturePath(directory, index, "source"),
      ShadowCheckpoint,
      readShadowCheckpoint.pipe(Effect.timeout("30 seconds")),
    );
    const window = yield* makeShadowWindow(new Map([[index, bucket.bucket]]));
    const logs = unionLogSlices([slice]);
    const candidate = yield* compareHourlyCandidates(window, logs, index);
    yield* publishCapture(
      capturePath(directory, index, "report"),
      JSON.stringify({
        index,
        capturedAt: new Date().toISOString(),
        bucketSha256: yield* fileDigest(capturePath(directory, index, "redis")),
        logsSha256: yield* fileDigest(capturePath(directory, index, "logs")),
        checkpointSha256: yield* fileDigest(capturePath(directory, index, "source")),
        provisional: true,
        candidate,
      }),
    );
    yield* Effect.logInfo("Captured completed observation hour", {
      index,
      accepted: bucket.bucket.limits.batch,
      archived: logs.length,
      status: candidate.status,
      replayed: candidate.comparisons.length,
    });
  });
}

export function collectDue(directory: string, now: number) {
  return Effect.gen(function* () {
    if (now >= EXPIRES) return yield* fail("The Dec 1 observation window has expired.");
    const completed = new Set<number>();

    for (let i = 0; i < 48; i++)
      if (yield* exists(capturePath(directory, i, "report"))) completed.add(i);
    const due = dueHours(now, completed);

    const [failures] = yield* Effect.partition(due, (index) =>
      captureHour(directory, index).pipe(
        Effect.tapError((error) =>
          Effect.logError("Capture failed", {
            index,
            reason: error instanceof CaptureFailed ? error.message : error._tag,
          }),
        ),
      ),
    );

    if (failures.length)
      return yield* fail(
        "One or more hourly captures failed. Inspect the private command log and retry those hours before retention expiry.",
      );
  });
}

export function finalizeShadow(directory: string) {
  return Effect.gen(function* () {
    const buckets = new Map<number, typeof ShadowBucket.Type>();
    const slices = [];

    const evidence = new Map<
      number,
      { report: typeof HourlyReport.Type; logs: readonly (typeof LogSlice.Type.logs)[number][] }
    >();

    for (let index = 0; index < 48; index++) {
      if (!(yield* exists(capturePath(directory, index, "report"))))
        return yield* fail(
          "Missing completed observation report for hour " +
            index +
            ". Retry collection before retention expiry.",
        );
      const redis = yield* read(capturePath(directory, index, "redis"), receipt);
      buckets.set(index, redis.bucket);
      const slice = yield* read(capturePath(directory, index, "logs"), LogSlice);
      const report = yield* read(capturePath(directory, index, "report"), HourlyReport);
      const checkpoint = yield* read(capturePath(directory, index, "source"), ShadowCheckpoint);
      const { from, to } = logInterval(index);
      const closedAt = WINDOW_START + (index + 1) * HOUR_MS;

      const stamps = [
        Date.parse(redis.capturedAt),
        Date.parse(slice.capturedAt),
        checkpoint.capturedAt,
        Date.parse(report.capturedAt),
      ];

      if (
        Date.parse(slice.from) !== from ||
        Date.parse(slice.to) !== to ||
        stamps.some((t) => !Number.isFinite(t) || t < closedAt || t >= EXPIRES)
      )
        return yield* fail("Hour " + index + " has evidence outside its scheduled interval.");

      if (
        report.index !== index ||
        report.bucketSha256 !== (yield* fileDigest(capturePath(directory, index, "redis"))) ||
        report.logsSha256 !== (yield* fileDigest(capturePath(directory, index, "logs"))) ||
        report.checkpointSha256 !== (yield* fileDigest(capturePath(directory, index, "source")))
      )
        return yield* fail(
          "Hour " +
            index +
            " has inconsistent input digests. Recover the original private receipts.",
        );
      slices.push(slice);
      evidence.set(index, { report, logs: unionLogSlices([slice]) });
    }

    const window = yield* makeShadowWindow(buckets);
    const logs = unionLogSlices(slices);
    const judged = corroborate(window, logs);
    const candidate = finalCandidateEvidence(window, logs, judged.matches, evidence);

    const boundedArchive = slices.map((s, index) => ({
      index,
      from: s.from,
      to: s.to,
      lowerBracket: s.lowerBracket,
      upperBracket: s.upperBracket,
      physicalPages: s.physicalPages,
      archivedRows: s.archivedRows,
      pageLimitReached: s.pageLimitReached,
      spansReceiverInterval:
        s.logs.some((r) => Date.parse(r.timestamp) <= Date.parse(s.from)) &&
        s.logs.some((r) => Date.parse(r.timestamp) >= WINDOW_START + (index + 1) * HOUR_MS),
      sha256: digest(JSON.stringify(s)),
    }));

    const truncated = boundedArchive.some((s) => s.pageLimitReached || !s.spansReceiverInterval);

    const verdict = JSON.stringify({
      start: WINDOW_START,
      end: WINDOW_END,
      summary: judged.summary,
      matches: judged.matches,
      candidate,
      slices: boundedArchive,
      gatedDays: 0,
    });

    const finalPath = join(directory, "final.json");

    if (!(yield* exists(finalPath))) yield* publishCapture(finalPath, verdict);
    else if ((yield* fileDigest(finalPath)) !== digest(verdict))
      return yield* fail("Existing final.json does not match these receipts.");
    yield* Effect.logInfo("Final deduplicated physical observation evidence", judged.summary);

    if (
      truncated ||
      !judged.summary.recordedBackendEvidenceSufficient ||
      candidate.missingCandidateEvidence ||
      candidate.differingOrderedPages ||
      candidate.differingExactCounts ||
      candidate.differingCurrentEligibility
    )
      return yield* fail(
        "Final evidence contains coverage gaps or search differences. Inspect the per-hour archive coverage and candidate counts in final.json.",
      );
  });
}
