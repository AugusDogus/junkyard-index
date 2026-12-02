import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { CaltonDocuments, CaltonReceiptUnavailable, runCaltonCensus } from "./census.ts";
import { CALTON_MAX_BODY_BYTES, CALTON_ORIGIN, caltonOwnedUrl } from "./html.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4));

const positive = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

const timestamp = positive.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const CaltonOrdinaryRelease = Schema.Struct({
  day,
  candidateRunId: uuid,
  legacyRunId: uuid,
  manifestSha256: digest,
});

export type CaltonOrdinaryRelease = typeof CaltonOrdinaryRelease.Type;

export const CaltonOrdinaryDocument = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(1000)),
  sha256: digest,
  bytes: positive.check(Schema.isLessThanOrEqualTo(CALTON_MAX_BODY_BYTES)),
});

export const CaltonOrdinaryManifest = Schema.Struct({
  source: Schema.Literal("calton"),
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
    accepted: positive,
  }),
  cursorSha256: digest,
  requests: positive.check(Schema.isLessThanOrEqualTo(2048)),
  bytes: positive.check(Schema.isLessThanOrEqualTo(256 * 1024 * 1024)),
  accepted: positive,
  recordsProcessed: positive,
  recordsRejected: Schema.Natural,
  duplicateVehicles: Schema.Natural,
  inventorySha256: digest,
  documents: Schema.Array(CaltonOrdinaryDocument).check(Schema.isBetweenLength(4, 2048)),
});

export type CaltonOrdinaryManifest = typeof CaltonOrdinaryManifest.Type;

export const CALTON_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const prefix = (release: CaltonOrdinaryRelease) =>
  `archive/calton/${release.day}/${release.legacyRunId}/`;

export const caltonManifestKey = (release: CaltonOrdinaryRelease) =>
  prefix(release) + "manifest/" + release.manifestSha256;

export function caltonDocumentPath(document: typeof CaltonOrdinaryDocument.Type) {
  return "document/" + sha256(document.url) + "/" + document.sha256;
}

export function caltonDocumentKey(
  release: CaltonOrdinaryRelease,
  document: typeof CaltonOrdinaryDocument.Type,
) {
  return prefix(release) + caltonDocumentPath(document);
}

export class InvalidCaltonArchive extends Schema.TaggedError<InvalidCaltonArchive>()(
  "InvalidCaltonArchive",
  { message: Schema.String },
) {}

function text(bytes: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function inventoryDigest(rows: Effect.Success<ReturnType<typeof runCaltonCensus>>["vehicles"]) {
  return sha256(
    JSON.stringify(
      [...rows]
        .sort((left, right) => (left.vin < right.vin ? -1 : left.vin > right.vin ? 1 : 0))
        .map((vehicle) =>
          Object.fromEntries(
            Object.entries(vehicle).sort(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0,
            ),
          ),
        ),
    ),
  );
}

export function replayCaltonOrdinary(
  release: CaltonOrdinaryRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, InvalidCaltonArchive>,
) {
  return Effect.gen(function* () {
    if (raw.byteLength > CALTON_MAX_MANIFEST_BYTES || sha256(raw) !== release.manifestSha256)
      return yield* new InvalidCaltonArchive({
        message: "Calton manifest differs from the sealed digest.",
      });

    const json = yield* Effect.try({
      try: () => text(raw),
      catch: () =>
        new InvalidCaltonArchive({ message: "Calton manifest contains malformed UTF-8." }),
    });

    const manifest = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(CaltonOrdinaryManifest),
      {
        onExcessProperty: "error",
      },
    )(json);

    const { startedAt, completedAt, documents, ordinaryClock, predecessor, recordsProcessed } =
      manifest;

    const byUrl = new Map(documents.map((row) => [row.url, row]));

    if (
      manifest.day !== release.day ||
      manifest.legacyRunId !== release.legacyRunId ||
      release.candidateRunId === release.legacyRunId ||
      predecessor.runId === release.legacyRunId ||
      predecessor.sourceRunId === manifest.sourceRunId ||
      predecessor.publishedAt >= startedAt ||
      new Date(startedAt).toISOString().slice(0, 10) !== release.day ||
      startedAt > completedAt ||
      completedAt > ordinaryClock.publishedAt ||
      ordinaryClock.commitStartedAt < startedAt ||
      ordinaryClock.publishedAt < ordinaryClock.commitStartedAt ||
      manifest.requests !== byUrl.size ||
      documents.length !== byUrl.size ||
      manifest.bytes !== documents.reduce((sum, row) => sum + row.bytes, 0) ||
      !byUrl.has(CALTON_ORIGIN + "/") ||
      !byUrl.has(CALTON_ORIGIN + "/parts/") ||
      documents.some(({ url }) => caltonOwnedUrl(url)?.href !== url) ||
      recordsProcessed !== manifest.accepted + manifest.recordsRejected + manifest.duplicateVehicles
    )
      return yield* new InvalidCaltonArchive({
        message:
          "Calton accepted legacy identity, dates, body roster or inventory accounting is inconsistent.",
      });

    const result = yield* runCaltonCensus(new Date(startedAt), predecessor.accepted).pipe(
      Effect.provideService(CaltonDocuments, {
        read: (url) =>
          Effect.gen(function* () {
            const document = byUrl.get(url);

            if (!document)
              return yield* new CaltonReceiptUnavailable({
                url,
                message: "Calton accepted body is missing from the sealed roster.",
              });

            const bytes = yield* read(caltonDocumentKey(release, document), document.bytes);

            if (bytes.byteLength !== document.bytes || sha256(bytes) !== document.sha256)
              return yield* new CaltonReceiptUnavailable({
                url,
                message: "Calton R2 body differs from the winning ordinary response.",
              });

            return yield* Effect.try({
              try: () => text(bytes),
              catch: () =>
                new CaltonReceiptUnavailable({
                  url,
                  message: "Calton accepted body contains malformed UTF-8.",
                }),
            });
          }).pipe(
            Effect.mapError(
              (cause) => new CaltonReceiptUnavailable({ url, message: cause.message }),
            ),
          ),
      }),
    );

    if (
      result.evidence.requests !== manifest.requests ||
      result.evidence.bytes !== manifest.bytes ||
      result.vehicles.length !== manifest.accepted ||
      result.accounting.recordsProcessed !== manifest.recordsProcessed ||
      result.accounting.recordsRejected !== manifest.recordsRejected ||
      result.accounting.duplicateVehicles !== manifest.duplicateVehicles ||
      inventoryDigest(result.vehicles) !== manifest.inventorySha256
    )
      return yield* new InvalidCaltonArchive({
        message:
          "Calton native rows or accounting differ from the accepted ordinary census. Preserve prior candidate inventory.",
      });

    return { manifest, result };
  });
}
