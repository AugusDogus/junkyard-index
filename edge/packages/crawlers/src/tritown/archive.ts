import { Effect, Schema } from "effect";
import {
  OrdinaryArchiveRelease,
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
  ordinarySha256,
} from "../ordinary-document.ts";
import { runTritownCensus, TritownDocuments, TritownError } from "./census.ts";
import { TRITOWN_MAX_PAGES } from "./target.ts";

export { OrdinaryArchiveRelease as TritownRelease };

export { TritownError };

export const TRITOWN_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const uuid = Schema.String.check(Schema.isUUID(4));
const stamp = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const pageCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TRITOWN_MAX_PAGES }));

const doc = Schema.Struct({
  url: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 * 1024 * 1024 })),
  sha256: digest,
});

const manifestSchema = Schema.Struct({
  source: Schema.Literal("tritown"),
  day: Schema.String,
  legacyRunId: uuid,
  sourceRunId: Schema.String,
  candidateRunId: uuid,
  startedAt: stamp,
  completedAt: stamp,
  ordinaryClock: Schema.Struct({ commitStartedAt: stamp, publishedAt: stamp }),
  previous: Schema.Struct({
    runId: uuid,
    publishedAt: stamp,
    accepted: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  accepted: Schema.Natural,
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Literal(0),
  activeVinSha256: digest,
  initialCursorSha256: digest,
  terminalCursorSha256: digest,
  pages: pageCount,
  checkpoints: Schema.NonEmptyArray(
    Schema.Struct({
      pagesBefore: Schema.Natural,
      pagesAfter: pageCount,
      beforeSha256: digest,
      afterSha256: digest,
      snapshotSha256: digest,
    }),
  ).check(Schema.isMaxLength(TRITOWN_MAX_PAGES)),
  documents: Schema.NonEmptyArray(doc).check(Schema.isMaxLength(TRITOWN_MAX_PAGES * 2)),
});

const invalid = (message: string) => new TritownError({ operation: "ordinary archive", message });

export const tritownManifestKey = (release: OrdinaryArchiveRelease) =>
  ordinaryArchivePrefix("tritown", release) + "manifest/" + release.manifestSha256;

export function replayTritownArchive(
  release: OrdinaryArchiveRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, TritownError>,
) {
  return Effect.gen(function* () {
    yield* Schema.decodeUnknownEffect(OrdinaryArchiveRelease)(release, {
      onExcessProperty: "error",
    });

    if (raw.length > TRITOWN_MAX_MANIFEST_BYTES || ordinarySha256(raw) !== release.manifestSha256)
      return yield* invalid("The manifest differs from its bounded release digest.");

    const manifest = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(Schema.fromJsonString(manifestSchema))(
          new TextDecoder("utf-8", { fatal: true }).decode(raw),
          { onExcessProperty: "error" },
        ),
      catch: () => invalid("The TriTown manifest has invalid fields or encoding."),
    });

    const {
      legacyRunId,
      sourceRunId,
      day,
      candidateRunId,
      startedAt,
      completedAt,
      ordinaryClock,
      previous,
      documents,
      checkpoints,
    } = manifest;

    if (
      legacyRunId !== release.legacyRunId ||
      sourceRunId !== legacyRunId + ":tritown" ||
      day !== release.day ||
      candidateRunId !== release.candidateRunId ||
      candidateRunId === legacyRunId ||
      previous.runId === legacyRunId ||
      new Date(startedAt).toISOString().slice(0, 10) !== day ||
      previous.publishedAt >= startedAt ||
      completedAt < startedAt ||
      ordinaryClock.commitStartedAt < completedAt ||
      ordinaryClock.publishedAt < ordinaryClock.commitStartedAt ||
      manifest.recordsProcessed !== manifest.accepted + manifest.recordsRejected ||
      documents.length !== manifest.pages + checkpoints.length
    )
      return yield* invalid(
        "Source identity, publication clock, or counts differ from the accepted run.",
      );
    let pages = 0;
    let cursor = ordinarySha256(JSON.stringify({ phase: "start" }));

    if (
      manifest.initialCursorSha256 !== cursor ||
      manifest.terminalCursorSha256 !== ordinarySha256(JSON.stringify({ phase: "complete" }))
    )
      return yield* invalid("The source cursor chain does not run from start to complete.");
    const sizes: number[] = [];

    for (const checkpoint of checkpoints) {
      const size = checkpoint.pagesAfter - pages;

      if (
        checkpoint.pagesBefore !== pages ||
        checkpoint.beforeSha256 !== cursor ||
        checkpoint.afterSha256 === cursor ||
        size < 1 ||
        size > 32
      )
        return yield* invalid("The accepted cursor chain is discontinuous.");
      sizes.push(size);
      cursor = checkpoint.afterSha256;
      pages = checkpoint.pagesAfter;
    }

    if (cursor !== manifest.terminalCursorSha256 || pages !== manifest.pages)
      return yield* invalid("The archive stops before the accepted terminal cursor.");

    const result = yield* runTritownCensus(previous.accepted, sizes).pipe(
      Effect.provideService(TritownDocuments, {
        read: (url, ordinal) =>
          Effect.gen(function* () {
            const entry = documents[ordinal];

            if (!entry || entry.url !== url)
              return yield* invalid("The next retained document differs from the native request.");

            const bytes = yield* read(
              ordinaryArchivePrefix("tritown", release) + ordinaryDocumentPath(entry),
              entry.bytes,
            );

            if (bytes.length !== entry.bytes || ordinarySha256(bytes) !== entry.sha256)
              return yield* invalid(
                "The original response differs from its recorded bytes or digest.",
              );

            return bytes;
          }),
      }),
    );

    if (
      result.evidence.requests !== documents.length ||
      result.evidence.pages !== manifest.pages ||
      result.evidence.checkpoints.length !== checkpoints.length ||
      result.vehicles.length !== manifest.accepted ||
      result.accounting.recordsProcessed !== manifest.recordsProcessed ||
      result.accounting.recordsRejected !== manifest.recordsRejected ||
      ordinarySha256(JSON.stringify(result.vehicles.map((v) => v.vin).sort())) !==
        manifest.activeVinSha256 ||
      result.evidence.checkpoints.some(
        (v, i) =>
          v.afterSha256 !== checkpoints[i]?.afterSha256 ||
          v.snapshotSha256 !== checkpoints[i]?.snapshotSha256 ||
          v.pagesAfter !== checkpoints[i]?.pagesAfter,
      )
    )
      return yield* invalid(
        "The native census disagrees with the winning checkpoint membership or final inventory.",
      );

    return { manifest, result };
  });
}
