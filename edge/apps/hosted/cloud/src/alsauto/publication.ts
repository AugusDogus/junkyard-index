import { createHash } from "node:crypto";
import {
  ALSAUTO_YARD,
  AlsautoReplay,
  replayAlsautoArchive,
} from "@junkyard-index/crawlers/alsauto-archive";
import { Effect, Schema } from "effect";
import { CensusIdentity, type CensusPart, type CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { conflict } from "../publication/source-policy.ts";

const uuid = Schema.String.check(Schema.isUUID(4));
const clock = AlsautoReplay.fields.startedAt;

export const AlsautoPublication = Schema.Struct({
  source: Schema.Literal("alsauto"),
  day: CensusIdentity.fields.day,
  runId: uuid,
  legacyRunId: uuid,
  ...AlsautoReplay.fields,
  predecessor: Schema.Struct({
    sourceRun: Schema.NonEmptyString,
    publishedAt: clock,
    accepted: Schema.Natural,
  }),
  ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
  controls: Schema.Natural,
  processed: Schema.Natural,
  accepted: Schema.Natural,
  rejected: Schema.Natural,
  duplicates: Schema.Natural,
});

export function alsautoRunId(sourceRun: string) {
  const bytes = createHash("sha256")
    .update("alsauto-publication/v1/" + sourceRun)
    .digest();

  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex", 0, 16);

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

type Release = typeof AlsautoPublication.Type;

export function alsautoPublicationIdentity(release: Release) {
  return {
    source: release.source,
    day: release.day,
    runId: release.runId,
    closureSha256: createHash("sha256").update(JSON.stringify(release)).digest("hex"),
  };
}

export const prepareAlsautoPublication = Effect.fnUntraced(function* (input: Release, raw: string) {
  const release = yield* Schema.decodeUnknownEffect(AlsautoPublication)(input, {
    onExcessProperty: "error",
  });

  const { ordinaryClock, predecessor, legacyRunId, startedAt } = release;

  if (
    release.runId === legacyRunId ||
    predecessor.sourceRun === legacyRunId + ":alsauto" ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}:alsauto$/i.test(
      predecessor.sourceRun,
    ) ||
    new Date(startedAt).toISOString().slice(0, 10) !== release.day ||
    predecessor.publishedAt >= startedAt ||
    ordinaryClock.commitStartedAt < startedAt ||
    ordinaryClock.publishedAt < ordinaryClock.commitStartedAt
  )
    return yield* conflict(
      "Al's publication requires a distinct source predecessor and ordered ordinary clocks.",
    );

  const result = yield* replayAlsautoArchive(
    {
      archiveDigest: release.archiveDigest,
      previousAcceptedCount: release.previousAcceptedCount,
      startedAt,
    },
    raw,
  );

  const { vehicles, observedVins, accounting } = result;

  if (
    release.controls !== result.controls ||
    release.accepted !== vehicles.length ||
    release.processed !== accounting.recordsProcessed ||
    release.rejected !== accounting.recordsRejected ||
    release.duplicates !== accounting.duplicateVehicles ||
    release.accepted < Math.floor(predecessor.accepted / 2)
  )
    return yield* conflict(
      "Franklin replay differs from the ordinary accounting or predecessor floor.",
    );

  const parts: CensusPart[] = [];

  for (let offset = 0; offset < vehicles.length; offset += 500) {
    const batch = vehicles.slice(offset, offset + 500),
      first = offset === 0;

    const rejected = first ? release.rejected : 0,
      reportedDuplicates = first ? release.duplicates : 0;

    const processed = batch.length + rejected + reportedDuplicates;
    const observed = batch.map(({ vin, locationCode }) => ({ vin, locationCode }));

    if (first)
      observed.push(...observedVins.map((vin) => ({ vin, locationCode: ALSAUTO_YARD.code })));
    parts.push({
      ordinal: parts.length,
      yards: first ? [ALSAUTO_YARD] : [],
      vehicles: batch,
      observed,
      raw: processed,
      processed,
      rejected,
      reportedDuplicates,
    });
  }

  const [first, ...rest] = parts;

  if (!first) return yield* conflict("Al's census has no accepted staging parts.");

  const manifest = {
    ...alsautoPublicationIdentity(release),
    startedAt,
    ordinaryClock,
    priorAccepted: predecessor.accepted,
    priorPublication: {
      sourceRun: predecessor.sourceRun,
      candidateRun: alsautoRunId(predecessor.sourceRun),
      publishedAt: predecessor.publishedAt,
    },
    yards: [{ code: ALSAUTO_YARD.code, disposition: "accepted" }],
    parts: [censusPartDigest(first), ...rest.map(censusPartDigest)],
    explicitlyObservedVins: observedVins,
    expected: {
      raw: release.processed,
      processed: release.processed,
      unique: release.accepted,
      rejected: release.rejected,
      reportedDuplicates: release.duplicates,
    },
  } satisfies CensusPlan;

  return { manifest, parts };
});
