import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  type InvalidNorthwestArchive,
  invalidNorthwest,
  NORTHWEST_MAX_REQUESTS,
  runNorthwestCensus,
} from "./census.ts";
import { censusDigest } from "../alshned/archive.ts";
import { NORTHWEST_MAX_BODY_BYTES } from "./html.ts";
import {
  NORTHWEST_DAY_MS,
  NORTHWEST_MAX_CURSOR_BYTES,
  northwestTerminalCensus,
} from "./predecessor.ts";
import { northwestSnapshot } from "./snapshot.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
);

const boundedBytes = (maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));

const body = Schema.Struct({ sha256: digest, bytes: boundedBytes(NORTHWEST_MAX_BODY_BYTES) });

export const NorthwestOrdinaryRelease = Schema.Struct({
  day,
  candidateRunId: uuid,
  legacyRunId: uuid,
  manifestSha256: digest,
});

export type NorthwestOrdinaryRelease = typeof NorthwestOrdinaryRelease.Type;

const BrowserDocument = Schema.Struct({
  ...body.fields,
  ordinal: Schema.Natural,
  url: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  browserRequestId: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  sentAt: timestamp,
  receivedAt: timestamp,
  finishedAt: timestamp,
  method: Schema.Literal("GET"),
  status: Schema.Literal(200),
  mimeType: Schema.Literal("text/html"),
});

type BrowserDocument = typeof BrowserDocument.Type;

export const NorthwestOrdinaryManifest = Schema.Struct({
  source: Schema.Literal("northwest"),
  evidenceKind: Schema.Literal("ordinary-browser-response"),
  legacyRunId: uuid,
  sourceRunId: Schema.NonEmptyString,
  day,
  startedAt: timestamp,
  completedAt: timestamp,
  ordinaryClock: Schema.Struct({ commitStartedAt: timestamp, publishedAt: timestamp }),
  predecessor: Schema.Struct({
    runId: uuid,
    sourceRunId: Schema.NonEmptyString,
    publishedAt: timestamp,
    accepted: Schema.Natural,
    cursor: Schema.Struct({ sha256: digest, bytes: boundedBytes(NORTHWEST_MAX_CURSOR_BYTES) }),
  }),
  requests: Schema.Natural,
  accepted: Schema.Natural,
  recordsProcessed: Schema.Natural,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
  inventorySha256: digest,
  modelsSha256: digest,
  documents: Schema.Array(BrowserDocument).check(Schema.isBetweenLength(4, NORTHWEST_MAX_REQUESTS)),
});

export type NorthwestOrdinaryManifest = typeof NorthwestOrdinaryManifest.Type;

export const NORTHWEST_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const maximumArchiveBytes = 256 * 1024 * 1024;
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

const prefix = (release: NorthwestOrdinaryRelease) =>
  `archive/northwest/${release.day}/${release.legacyRunId}/`;

export const northwestManifestKey = (release: NorthwestOrdinaryRelease) =>
  prefix(release) + "manifest/" + release.manifestSha256;

export function northwestDocumentPath(document: BrowserDocument) {
  return "document/" + document.ordinal + "/" + document.sha256;
}

export function northwestDocumentKey(release: NorthwestOrdinaryRelease, document: BrowserDocument) {
  return prefix(release) + northwestDocumentPath(document);
}

export function northwestPredecessorPath(manifest: NorthwestOrdinaryManifest) {
  return "predecessor/" + manifest.predecessor.cursor.sha256;
}

export function northwestPredecessorKey(
  release: NorthwestOrdinaryRelease,
  manifest: NorthwestOrdinaryManifest,
) {
  return prefix(release) + northwestPredecessorPath(manifest);
}

export function northwestInventoryDigest(
  vehicles: ReturnType<typeof northwestSnapshot>["vehicles"],
) {
  return censusDigest(
    [...vehicles].sort((left, right) => (left.vin < right.vin ? -1 : left.vin > right.vin ? 1 : 0)),
  );
}

const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

function verifyManifest(release: NorthwestOrdinaryRelease, manifest: NorthwestOrdinaryManifest) {
  const { documents, startedAt, completedAt, predecessor, ordinaryClock } = manifest;
  const actualDay = new Date(startedAt).toISOString().slice(0, 10);

  if (
    release.day !== manifest.day ||
    manifest.day !== actualDay ||
    release.legacyRunId !== manifest.legacyRunId ||
    manifest.sourceRunId !== release.legacyRunId + ":northwest" ||
    predecessor.sourceRunId !== predecessor.runId + ":northwest" ||
    predecessor.publishedAt >= startedAt ||
    startedAt > completedAt ||
    completedAt > ordinaryClock.commitStartedAt ||
    ordinaryClock.commitStartedAt > ordinaryClock.publishedAt ||
    documents.length !== manifest.requests ||
    new Set(documents.map((d) => d.browserRequestId)).size !== documents.length ||
    documents.reduce((sum, d) => sum + d.bytes, 0) > maximumArchiveBytes ||
    documents.some(
      (d, index) =>
        d.ordinal !== index ||
        d.sentAt < (documents[index - 1]?.finishedAt ?? startedAt) ||
        d.receivedAt < d.sentAt ||
        d.finishedAt < d.receivedAt ||
        d.finishedAt > completedAt,
    )
  )
    throw new Error(
      "Northwest manifest has an invalid clock, physical receipt sequence or run binding.",
    );
}

export function replayNorthwestOrdinary(
  release: NorthwestOrdinaryRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, InvalidNorthwestArchive>,
) {
  return Effect.gen(function* () {
    if (
      !raw.byteLength ||
      raw.byteLength > NORTHWEST_MAX_MANIFEST_BYTES ||
      sha256(raw) !== release.manifestSha256
    )
      return yield* invalidNorthwest(
        "Northwest manifest differs from its sealed length or digest.",
      );

    const manifest = yield* Effect.try({
      try: () => {
        const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(NorthwestOrdinaryManifest))(
          text(raw),
          {
            onExcessProperty: "error",
          },
        );

        verifyManifest(release, parsed);

        return parsed;
      },
      catch: (cause) => invalidNorthwest("Invalid Northwest archive manifest: " + String(cause)),
    });

    const verified = (key: string, claim: { sha256: string; bytes: number }) =>
      Effect.gen(function* () {
        const bytes = yield* read(key, claim.bytes);

        if (bytes.length !== claim.bytes || sha256(bytes) !== claim.sha256)
          return yield* invalidNorthwest(
            "Northwest archive object differs from its sealed length or digest: " + key,
          );

        return yield* Effect.try({
          try: () => text(bytes),
          catch: () => invalidNorthwest("Northwest archive contains malformed UTF-8: " + key),
        });
      });

    const prior = manifest.predecessor;

    const cursor = yield* verified(northwestPredecessorKey(release, manifest), prior.cursor);

    const previous = yield* Effect.try({
      try: () => northwestTerminalCensus(cursor),
      catch: (cause) => invalidNorthwest("Invalid Northwest predecessor census: " + String(cause)),
    });

    const previousAccepted = yield* Effect.try({
      try: () => northwestSnapshot(previous.models.flatMap((m) => m.page.records)).vehicles.length,
      catch: (cause) =>
        invalidNorthwest("Invalid Northwest predecessor inventory: " + String(cause)),
    });

    if (previousAccepted !== prior.accepted)
      return yield* invalidNorthwest(
        "Northwest predecessor replay differs from its independently accepted count.",
      );

    const result = yield* runNorthwestCensus(
      Math.floor(manifest.startedAt / NORTHWEST_DAY_MS),
      previous,
      (ordinal, url) => {
        const claim = manifest.documents[ordinal];

        if (!claim || claim.url !== url)
          return Effect.fail(
            invalidNorthwest(
              `Northwest winning request ${ordinal} does not match its next published destination ${url}.`,
            ),
          );

        return verified(northwestDocumentKey(release, claim), claim);
      },
    );

    const { recordsProcessed, recordsRejected, duplicateVehicles } = result.accounting;

    if (
      result.evidence.requests !== manifest.requests ||
      result.modelsSha256 !== manifest.modelsSha256 ||
      result.vehicles.length !== manifest.accepted ||
      recordsProcessed !== manifest.recordsProcessed ||
      recordsRejected !== manifest.recordsRejected ||
      duplicateVehicles !== manifest.duplicateVehicles ||
      northwestInventoryDigest(result.vehicles) !== manifest.inventorySha256
    )
      return yield* invalidNorthwest(
        "Northwest replay differs from its independently accepted inventory or accounting.",
      );

    return { manifest, result };
  });
}

export { invalidNorthwest } from "./census.ts";
