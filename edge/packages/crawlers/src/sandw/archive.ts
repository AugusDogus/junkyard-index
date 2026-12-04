import { Effect, Schema } from "effect";
import {
  OrdinaryArchiveRelease,
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
  ordinarySha256,
} from "../ordinary-document.ts";
import { runSandwCensus, SandwError } from "./census.ts";
import { SANDW_CENSUS_REQUESTS, SANDW_YARD } from "./yard.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const stamp = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const uuid = Schema.String.check(Schema.isUUID(4));

const document = Schema.Struct({
  url: Schema.NonEmptyString,
  yard: Schema.Literal(SANDW_YARD.code),
  method: Schema.Literal("GET"),
  status: Schema.Literal(200),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 })),
  sha256: digest,
});

const manifestSchema = Schema.Struct({
  source: Schema.Literal("sandw"),
  version: Schema.Literal(1),
  day: OrdinaryArchiveRelease.fields.day,
  candidateRunId: uuid,
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  previous: Schema.Struct({ runId: uuid, publishedAt: stamp, accepted: Schema.Natural }),
  startedAt: stamp,
  completedAt: stamp,
  ordinaryClock: Schema.Struct({ commitStartedAt: stamp, publishedAt: stamp }),
  documents: Schema.Array(document).check(Schema.isMinLength(5), Schema.isMaxLength(5)),
  accepted: Schema.Natural,
  processed: Schema.Natural,
  rejected: Schema.Natural,
  duplicates: Schema.Natural,
  winningSnapshotSha256: digest,
});

const invalid = (message: string) => new SandwError({ operation: "ordinary archive", message });
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(manifestSchema));

// Hash the winning normalized Blob's listing fields and explicit observation set.
// A sorted membership alone cannot detect changed donor data.
export function sandwSnapshotDigest(
  vehicles: readonly { readonly vin: string }[],
  explicitlyObserved: readonly string[],
) {
  const rows = vehicles
    .toSorted((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0))
    .map((v) => Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  return ordinarySha256(JSON.stringify([rows, [...new Set(explicitlyObserved)].sort()]));
}

export function replaySandwArchive<E, R>(
  release: OrdinaryArchiveRelease,
  raw: Uint8Array,
  read: (key: string, size: number) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    yield* Schema.decodeUnknownEffect(OrdinaryArchiveRelease)(release, {
      onExcessProperty: "error",
    });

    if (raw.length > 16 * 1024 || ordinarySha256(raw) !== release.manifestSha256)
      return yield* invalid("S&W manifest differs from the bounded release digest.");

    const manifest = yield* Effect.try({
      try: () =>
        decodeManifest(new TextDecoder("utf-8", { fatal: true }).decode(raw), {
          onExcessProperty: "error",
        }),
      catch: () => invalid("S&W manifest fields or encoding are invalid."),
    });

    const { previous, startedAt, completedAt, ordinaryClock, legacyRunId, documents } = manifest;

    if (
      manifest.day !== release.day ||
      manifest.candidateRunId !== release.candidateRunId ||
      legacyRunId !== release.legacyRunId ||
      manifest.sourceRunId !== legacyRunId + ":sandw" ||
      new Set([manifest.candidateRunId, legacyRunId, previous.runId]).size !== 3 ||
      new Date(startedAt).toISOString().slice(0, 10) !== manifest.day ||
      previous.publishedAt >= startedAt ||
      startedAt > completedAt ||
      completedAt > ordinaryClock.commitStartedAt ||
      ordinaryClock.commitStartedAt > ordinaryClock.publishedAt ||
      documents.some((v, i) => v.url !== SANDW_CENSUS_REQUESTS[i])
    )
      return yield* invalid(
        "S&W source identity, publication clocks or ordered destinations differ from the ordinary run.",
      );

    const snapshot = yield* runSandwCensus(previous.accepted, (url, i) =>
      Effect.gen(function* () {
        const doc = documents[i];

        if (!doc || doc.url !== url)
          return yield* invalid("S&W archive lacks the next requested response.");

        const bytes = yield* read(
          ordinaryArchivePrefix("sandw", release) + ordinaryDocumentPath(doc),
          doc.bytes,
        );

        if (bytes.length !== doc.bytes || ordinarySha256(bytes) !== doc.sha256)
          return yield* invalid("S&W archived response differs from its original bytes.");

        return bytes;
      }),
    );

    const { accounting, vehicles, observedVins } = snapshot;

    if (
      vehicles.length !== manifest.accepted ||
      accounting.recordsProcessed !== manifest.processed ||
      accounting.duplicateVehicles !== manifest.duplicates ||
      accounting.recordsRejected !== manifest.rejected ||
      sandwSnapshotDigest(vehicles, observedVins) !== manifest.winningSnapshotSha256
    )
      return yield* invalid("S&W replay differs from the winning ordinary snapshot or accounting.");

    return { manifest, snapshot };
  });
}
