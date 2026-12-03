import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { armySnapshot } from "../army/snapshot.ts";
import { partsGaloreSnapshot } from "../partsgalore/snapshot.ts";
import { SingleCatalogSource, singleCatalogSources } from "./source.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4));

const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
);

const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const SingleCatalogRelease = Schema.Struct({
  source: SingleCatalogSource,
  day,
  candidateRunId: uuid,
  legacyRunId: uuid,
  manifestSha256: digest,
});

export type SingleCatalogRelease = typeof SingleCatalogRelease.Type;

const manifestSchema = Schema.Struct({
  source: SingleCatalogSource,
  day,
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  startedAt: timestamp,
  completedAt: timestamp,
  ordinaryClock: Schema.Struct({ commitStartedAt: timestamp, publishedAt: timestamp }),
  predecessor: Schema.Struct({
    runId: uuid,
    sourceRunId: Schema.NonEmptyString,
    publishedAt: timestamp,
    accepted: count,
  }),
  document: Schema.Struct({
    url: Schema.String,
    status: Schema.Literal(200),
    sentAt: timestamp,
    receivedAt: timestamp,
    finishedAt: timestamp,
    bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000_000 })),
    sha256: digest,
  }),
  accepted: count,
  processed: count,
  rejected: count,
  duplicates: count,
  snapshotSha256: digest,
});

export const MAX_SINGLE_CATALOG_MANIFEST_BYTES = 16 * 1024;
const utf8 = (raw: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(raw);
const sha = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");

const snapshotDigest = (
  vehicles: readonly { vin: string; locationCode: string }[],
  observedVins: readonly string[],
) => {
  const membership = vehicles
    .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
    .sort();

  return createHash("sha256")
    .update(JSON.stringify([membership, [...new Set(observedVins)].sort()]))
    .digest("hex");
};

const prefix = (release: SingleCatalogRelease) =>
  `archive/${release.source}/${release.day}/${release.legacyRunId}/`;

export const singleCatalogManifestKey = (release: SingleCatalogRelease) =>
  prefix(release) + "manifest/" + release.manifestSha256;

const bodyKey = (release: SingleCatalogRelease, bodySha256: string) =>
  prefix(release) + "document/" + bodySha256;

export class InvalidSingleCatalog extends Schema.TaggedError<InvalidSingleCatalog>()(
  "InvalidSingleCatalog",
  { message: Schema.String },
) {}

const problem = (message: string) => new InvalidSingleCatalog({ message });

export function replaySingleCatalogOrdinary(
  release: SingleCatalogRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, InvalidSingleCatalog>,
) {
  return Effect.gen(function* () {
    if (raw.length > MAX_SINGLE_CATALOG_MANIFEST_BYTES || sha(raw) !== release.manifestSha256)
      return yield* problem("The ordinary catalog manifest differs from its approved digest.");

    const json = yield* Effect.try({
      try: () => utf8(raw),
      catch: () => problem("The ordinary catalog manifest contains invalid UTF-8."),
    });

    const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(manifestSchema))(
      json,
      { onExcessProperty: "error" },
    );

    const rules = singleCatalogSources[release.source];

    const {
      startedAt,
      completedAt,
      ordinaryClock,
      predecessor,
      document,
      accepted,
      processed,
      rejected,
      duplicates,
    } = manifest;

    if (
      manifest.source !== release.source ||
      manifest.day !== release.day ||
      manifest.legacyRunId !== release.legacyRunId ||
      release.candidateRunId === release.legacyRunId ||
      predecessor.runId === manifest.legacyRunId ||
      manifest.sourceRunId !== `${manifest.legacyRunId}:${manifest.source}` ||
      predecessor.sourceRunId !== `${predecessor.runId}:${manifest.source}` ||
      predecessor.publishedAt >= startedAt ||
      predecessor.accepted < rules.minimum ||
      new Date(startedAt).toISOString().slice(0, 10) !== release.day ||
      startedAt > document.sentAt ||
      document.sentAt > document.receivedAt ||
      document.receivedAt > document.finishedAt ||
      document.finishedAt > completedAt ||
      new Date(document.finishedAt).toISOString().slice(0, 10) !== release.day ||
      completedAt > ordinaryClock.publishedAt ||
      ordinaryClock.commitStartedAt < startedAt ||
      ordinaryClock.publishedAt < ordinaryClock.commitStartedAt ||
      document.url !== rules.url ||
      document.bytes > rules.maximumBytes ||
      accepted < rules.minimum ||
      accepted + rejected + duplicates !== processed
    )
      return yield* problem(
        "The winning catalog disagrees with its approved source, yard, time or accepted counts.",
      );

    const rawBody = yield* read(bodyKey(release, document.sha256), document.bytes);

    if (rawBody.length !== document.bytes || sha(rawBody) !== document.sha256)
      return yield* problem(
        "The ordinary catalog body differs from its physical response receipt.",
      );

    const parse = release.source === "partsgalore" ? partsGaloreSnapshot : armySnapshot;

    const snapshot = yield* Effect.try({
      try: () => parse(utf8(rawBody)),
      catch: (cause) => problem(cause instanceof Error ? cause.message : "Catalog parsing failed."),
    });

    const snapshotSha256 = snapshotDigest(snapshot.vehicles, snapshot.observedVins);

    if (
      snapshot.vehicles.length !== accepted ||
      snapshot.accounting.processed !== processed ||
      snapshot.accounting.rejected !== rejected ||
      snapshot.accounting.duplicates !== duplicates ||
      snapshotSha256 !== manifest.snapshotSha256
    )
      return yield* problem(
        "Replayed catalog differs from the winning legacy VIN membership and presence evidence.",
      );

    return { manifest, snapshot };
  });
}
