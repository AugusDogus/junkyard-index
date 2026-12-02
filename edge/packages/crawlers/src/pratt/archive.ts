import { Effect, Schema } from "effect";
import {
  ordinaryArchivePrefix,
  OrdinaryArchiveRelease,
  ordinaryDocumentPath,
  ordinarySha256,
  readOrdinaryDocument,
} from "../ordinary-document.ts";
import {
  PRATT_MAX_BODY_BYTES,
  PRATT_MAX_BYTES,
  PRATT_MAX_DOCUMENTS,
  PrattDocuments,
  PrattError,
  runPrattCensus,
} from "./census.ts";
import { prattOwnedUrl } from "./html.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const uuid = Schema.String.check(Schema.isUUID(4));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
const stamp = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));

const document = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(1000)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PRATT_MAX_BODY_BYTES })),
  sha256: digest,
});

export const PrattOrdinaryManifest = Schema.Struct({
  source: Schema.Literal("pratt"),
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  candidateRunId: uuid,
  day,
  startedAt: stamp,
  completedAt: stamp,
  ordinaryClock: Schema.Struct({ commitStartedAt: stamp, publishedAt: stamp }),
  previous: Schema.Struct({
    runId: uuid,
    sourceRunId: Schema.NonEmptyString,
    accepted: Schema.Int.check(Schema.isGreaterThan(0)),
    publishedAt: stamp,
  }),
  publicationSequence: Schema.Int.check(Schema.isGreaterThan(0)),
  cursorSha256: digest,
  ordinarySnapshotSha256: digest,
  documentsSha256: digest,
  requests: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: PRATT_MAX_DOCUMENTS })),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PRATT_MAX_BYTES })),
  accepted: Schema.Natural,
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
  activeVinSha256: digest,
  documents: Schema.NonEmptyArray(document).check(Schema.isMaxLength(PRATT_MAX_DOCUMENTS)),
});

const invalid = (message: string) => new PrattError({ operation: "ordinary archive", message });

type DocumentReceipt = typeof document.Type;

const documentsDigest = (rows: readonly DocumentReceipt[]) =>
  ordinarySha256(JSON.stringify(rows.map(({ url, sha256, bytes }) => [url, sha256, bytes])));

export const PRATT_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const PrattOrdinaryRelease = OrdinaryArchiveRelease;

export type PrattOrdinaryRelease = OrdinaryArchiveRelease;

export const prattManifestKey = (release: PrattOrdinaryRelease) =>
  ordinaryArchivePrefix("pratt", release) + "manifest/" + release.manifestSha256;

export { PrattError };

export function replayPrattArchive(
  release: PrattOrdinaryRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, PrattError>,
) {
  return Effect.gen(function* () {
    if (raw.length > PRATT_MAX_MANIFEST_BYTES || ordinarySha256(raw) !== release.manifestSha256)
      return yield* invalid("The Pratt source manifest differs from its pinned digest.");

    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(raw),
      catch: () => invalid("The Pratt source manifest is malformed UTF-8."),
    });

    const manifest = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PrattOrdinaryManifest),
    )(text, { onExcessProperty: "error" });

    const { startedAt, completedAt, ordinaryClock, previous, documents, legacyRunId } = manifest;

    if (
      manifest.day !== release.day ||
      manifest.legacyRunId !== release.legacyRunId ||
      manifest.candidateRunId !== release.candidateRunId ||
      manifest.sourceRunId !== legacyRunId + ":pratt" ||
      manifest.candidateRunId === legacyRunId ||
      new Date(startedAt).toISOString().slice(0, 10) !== manifest.day ||
      previous.runId === legacyRunId ||
      previous.sourceRunId !== previous.runId + ":pratt" ||
      previous.publishedAt >= startedAt ||
      startedAt > completedAt ||
      completedAt > ordinaryClock.commitStartedAt ||
      ordinaryClock.commitStartedAt > ordinaryClock.publishedAt ||
      manifest.requests !== documents.length ||
      manifest.bytes !== documents.reduce((sum, entry) => sum + entry.bytes, 0) ||
      documentsDigest(documents) !== manifest.documentsSha256 ||
      new Set(documents.map((entry) => entry.url)).size !== documents.length ||
      documents.some(({ url }) => prattOwnedUrl(url)?.href !== url) ||
      manifest.recordsProcessed !==
        manifest.accepted + manifest.recordsRejected + manifest.duplicateVehicles
    )
      return yield* invalid("Pratt archive differs from the accepted ordinary source run.");

    const result = yield* runPrattCensus(previous.accepted).pipe(
      Effect.provideService(PrattDocuments, {
        read(url, ordinal) {
          const entry = documents[ordinal];

          if (!entry || entry.url !== url)
            return Effect.fail(
              invalid("The Pratt archive is missing its next ordered native control."),
            );

          return readOrdinaryDocument(
            entry,
            read(
              ordinaryArchivePrefix("pratt", release) + ordinaryDocumentPath(entry),
              entry.bytes,
            ),
            invalid,
          );
        },
      }),
    );

    const { vehicles, accounting, evidence } = result;
    const vins = vehicles.map(({ vin }) => vin).sort();
    const observed = [...new Set(result.observedVins)].sort();

    const membership = vehicles
      .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
      .sort();

    if (
      evidence.requests !== manifest.requests ||
      evidence.bytes !== manifest.bytes ||
      vehicles.length !== manifest.accepted ||
      accounting.recordsProcessed !== manifest.recordsProcessed ||
      accounting.recordsRejected !== manifest.recordsRejected ||
      accounting.duplicateVehicles !== manifest.duplicateVehicles ||
      ordinarySha256(JSON.stringify(vins)) !== manifest.activeVinSha256 ||
      ordinarySha256(JSON.stringify([membership, observed])) !== manifest.ordinarySnapshotSha256
    )
      return yield* invalid(
        "Pratt replay disagrees with accepted ordinary accounting or Hoxie VINs.",
      );

    return { manifest, result };
  });
}
