import {
  ArchiveDigest,
  decodeOrdinaryProviderSegment,
  invalidArchive,
  ordinarySnapshotDigest,
  sha256,
} from "@junkyard-index/crawlers/ordinary-provider-archive";
import {
  advanceWeberbrothersReplay,
  completeWeberbrothersReplay,
  emptyWeberbrothersReplay,
  readWeberbrothersSegment,
} from "@junkyard-index/crawlers/weberbrothers-replay";
import { inspectWeberbrothersSnapshot } from "@junkyard-index/crawlers/weberbrothers-snapshot";
import { Effect, Schema } from "effect";
import { CensusIdentity, CensusPlan } from "../publication/contracts.ts";

const maximumDocuments = 9728;
const maximumBytes = 4 * 1024 * 1024 * 1024;

export const WeberbrothersRun = Schema.Struct({
  source: Schema.Literal("weberbrothers"),
  day: CensusIdentity.fields.day,
  runId: Schema.String.check(Schema.isUUID()),
  startedAt: CensusPlan.fields.startedAt,
  ordinaryClock: Schema.Struct({
    commitStartedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    publishedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  }),
  pages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumDocuments })),
  accepted: Schema.Natural,
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
});

export const WeberbrothersManifest = Schema.Struct({
  ...WeberbrothersRun.fields,
  startCursorSha256: ArchiveDigest,
  terminalCursorSha256: ArchiveDigest,
  segments: Schema.NonEmptyArray(ArchiveDigest).check(Schema.isMaxLength(maximumDocuments)),
});

export const WeberbrothersRelease = Schema.Struct({
  source: WeberbrothersRun.fields.source,
  day: WeberbrothersRun.fields.day,
  runId: WeberbrothersRun.fields.runId,
  closureSha256: ArchiveDigest,
});

export type WeberbrothersManifest = typeof WeberbrothersManifest.Type;

export type WeberbrothersRelease = typeof WeberbrothersRelease.Type;

export const weberbrothersArchivePrefix = (run: Pick<WeberbrothersRelease, "day" | "runId">) =>
  `archive/weberbrothers/${run.day}/${run.runId}/ordinary`;

export const decodeWeberbrothersManifest = Effect.fnUntraced(function* (
  release: WeberbrothersRelease,
  raw: Uint8Array,
) {
  if (sha256(raw) !== release.closureSha256)
    return yield* invalidArchive("Weber Brothers manifest differs from the approved day.");

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(raw),
    catch: () => invalidArchive("Weber Brothers manifest is not valid UTF-8."),
  });

  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(WeberbrothersManifest))(
    text,
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(() => invalidArchive("Weber Brothers manifest has an invalid shape.")));

  if (
    manifest.day !== release.day ||
    manifest.runId !== release.runId ||
    manifest.ordinaryClock.commitStartedAt < manifest.startedAt ||
    manifest.ordinaryClock.publishedAt < manifest.ordinaryClock.commitStartedAt
  )
    return yield* invalidArchive(
      "Weber Brothers manifest does not identify the approved ordinary publication.",
    );

  return manifest;
});

export function replayWeberbrothersDay(manifest: WeberbrothersManifest) {
  const progress = emptyWeberbrothersReplay();
  let pages = 0;
  let bytes = 0;
  let cursor = manifest.startCursorSha256;
  let snapshotSha256: string | undefined;
  let ordinal = 0;
  let observedAt = manifest.startedAt;

  const read = Effect.fnUntraced(function* (compressed: Uint8Array, expected: string) {
    const segment = yield* decodeOrdinaryProviderSegment(compressed, expected);
    const { checkpoint, step } = segment;

    if (
      segment.source !== manifest.source ||
      step.runId !== manifest.runId ||
      checkpoint.beforeSha256 !== cursor ||
      checkpoint.afterSha256 === cursor ||
      checkpoint.pagesBefore !== pages ||
      checkpoint.pagesAfter <= pages ||
      checkpoint.pagesAfter > manifest.pages
    )
      return yield* invalidArchive(
        "Weber Brothers archive does not continue the winning checkpoint.",
      );

    let latest = observedAt;

    for (const attempt of segment.attempts) {
      if (attempt.sentAt < latest)
        return yield* invalidArchive(
          "Weber Brothers receipt overlaps or predates the accepted run.",
        );

      latest = attempt.finishedAt ?? attempt.receivedAt ?? attempt.sentAt;
    }

    if (latest > manifest.ordinaryClock.commitStartedAt)
      return yield* invalidArchive(
        "Weber Brothers receipt extends beyond the ordinary commit claim.",
      );

    const result = yield* Effect.try({
      try: () => readWeberbrothersSegment(progress, segment),
      catch: () =>
        invalidArchive(
          `Weber Brothers source responses in segment ${ordinal + 1} do not form the expected complete native catalog.`,
        ),
    });

    const compact = { ...result, checkpoint, observedAt: latest };

    if (Buffer.byteLength(JSON.stringify(compact)) > 512 * 1024)
      return yield* invalidArchive(
        "Weber Brothers segment exceeds the durable step result size limit.",
      );

    return compact;
  });

  function append({
    entries,
    checkpoint,
    bytes: segmentBytes,
    observedAt: latest,
  }: Effect.Success<ReturnType<typeof read>>) {
    pages = checkpoint.pagesAfter;
    cursor = checkpoint.afterSha256;
    snapshotSha256 = checkpoint.snapshotSha256;
    bytes += segmentBytes;
    ordinal++;
    observedAt = latest;
    advanceWeberbrothersReplay(progress, entries);
  }

  const finish = Effect.gen(function* () {
    if (
      cursor !== manifest.terminalCursorSha256 ||
      ordinal !== manifest.segments.length ||
      pages !== manifest.pages ||
      bytes > maximumBytes ||
      !completeWeberbrothersReplay(progress)
    )
      return yield* invalidArchive(
        "Weber Brothers archive lacks its complete accepted terminal catalog.",
      );

    const snapshot = inspectWeberbrothersSnapshot(progress.records);
    const { recordsProcessed, recordsRejected, duplicateVehicles } = snapshot.accounting;

    if (
      snapshot.vehicles.length !== manifest.accepted ||
      recordsProcessed !== manifest.recordsProcessed ||
      recordsRejected !== manifest.recordsRejected ||
      duplicateVehicles !== manifest.duplicateVehicles ||
      ordinarySnapshotDigest(snapshot.vehicles, snapshot.observedVins) !== snapshotSha256
    )
      return yield* invalidArchive(
        "Weber Brothers replay differs from accepted ordinary membership, presence or accounting.",
      );

    return { ...snapshot, bytes, pages };
  });

  return { read, append, finish };
}
