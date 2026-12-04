import {
  PICKAPARTVA_DOCUMENTS,
  PickapartvaCensusError,
  PickapartvaDocuments,
  replayPickapartvaCensus,
} from "@junkyard-index/crawlers/pickapartva-census";
import {
  PICKAPARTVA_DOCUMENT_BYTES,
  PICKAPARTVA_YARD_CODES,
  pickapartvaDocumentYards,
} from "@junkyard-index/crawlers/pickapartva-yard";
import { Effect, Schema } from "effect";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { digest, provenance, uuid } from "../native-archive/contract.ts";
import { readNativeArchive } from "../native-archive/read.ts";
import { type CensusPart } from "../publication/contracts.ts";

const stamp = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(7500));

const yard = Schema.Struct({
  code: Schema.Literals(PICKAPARTVA_YARD_CODES),
  accepted: count,
  vinSha256: digest,
  updatedAt: Schema.optionalKey(stamp),
});

export const PickapartvaAcceptance = Schema.Struct({
  source: Schema.Literal("pickapartva"),
  day,
  runId: uuid,
  sourceRunId: Schema.NonEmptyString,
  status: Schema.Literal("success"),
  acceptanceStatus: Schema.Literal("accepted"),
  phase: Schema.Literal("complete"),
  documentSha256: digest,
  startedAt: stamp,
  completedAt: stamp,
  commitStartedAt: stamp,
  publishedAt: stamp,
  publicationSequence: Schema.Natural.check(Schema.isGreaterThan(0)),
  pages: Schema.Natural.check(Schema.isBetween({ minimum: 1, maximum: 15 })),
  processed: count,
  unique: count,
  rejected: count,
  duplicates: count,
  yards: Schema.Tuple([yard, yard]),
});

const document = Schema.Struct({
  attemptId: uuid,
  url: Schema.String.check(Schema.isMaxLength(512)),
  logicalKeySha256: digest,
  sha256: digest,
  bytes: Schema.Natural.check(
    Schema.isBetween({ minimum: 1, maximum: PICKAPARTVA_DOCUMENT_BYTES }),
  ),
});

export const PickapartvaManifest = Schema.Struct({
  version: Schema.Literal(1),
  acceptance: PickapartvaAcceptance,
  documents: Schema.NonEmptyArray(document).check(Schema.isMaxLength(PICKAPARTVA_DOCUMENTS)),
});

const fail = (message: string) => new PickapartvaCensusError({ message });

type SourceClosure = typeof PickapartvaManifest.Type;

type Document = typeof document.Type;

export function pickapartvaDocumentsDigest(documents: readonly Document[]) {
  return sha256(
    JSON.stringify(
      documents.map(({ attemptId, url, logicalKeySha256, sha256: digest, bytes }) => [
        attemptId,
        url,
        logicalKeySha256,
        digest,
        bytes,
      ]),
    ),
  );
}

export function archivedPickapartvaDocument<E>(
  acceptance: typeof PickapartvaAcceptance.Type,
  input: Document,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const localYards = pickapartvaDocumentYards(input.url);

    if (!localYards) return yield* fail("Unknown native Pick-A-Part VA archive route.");

    const attempt = provenance({
      source: acceptance.source,
      stack: "vercel",
      day: acceptance.day,
      runId: acceptance.runId,
      attemptId: input.attemptId,
      logicalKeySha256: input.logicalKeySha256,
      url: input.url,
      method: "GET",
      requestBodySha256: sha256(""),
      localYards,
    });

    const result = yield* readNativeArchive({ kind: "observed", identity: attempt }, archive);

    if (
      result.kind !== "document" ||
      !("sentAt" in result) ||
      result.status !== 200 ||
      result.contentType !== "text/html" ||
      result.bytes.length !== input.bytes ||
      result.sha256 !== input.sha256
    )
      return yield* fail("The Pick-A-Part VA response differs from its physical observation.");

    return {
      body: yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes),
        catch: () => fail("Invalid UTF-8 Pick-A-Part VA response."),
      }),
      sentAt: result.sentAt,
      finishedAt: result.finishedAt,
    };
  });
}

export function matchPickapartvaClosure<E, R>(
  closure: SourceClosure,
  accepted: typeof PickapartvaAcceptance.Type,
  load: (input: Document) => Effect.Effect<
    {
      body: string;
      sentAt: number;
      finishedAt: number;
    },
    E,
    R
  >,
) {
  return Effect.gen(function* () {
    if (
      !Schema.toEquivalence(PickapartvaAcceptance)(closure.acceptance, accepted) ||
      accepted.sourceRunId !== accepted.runId + ":pickapartva" ||
      pickapartvaDocumentsDigest(closure.documents) !== accepted.documentSha256 ||
      new Date(accepted.startedAt).toISOString().slice(0, 10) !== accepted.day ||
      accepted.startedAt > accepted.completedAt ||
      accepted.completedAt > accepted.commitStartedAt ||
      accepted.commitStartedAt > accepted.publishedAt ||
      accepted.processed !== accepted.unique + accepted.rejected + accepted.duplicates ||
      new Set(closure.documents.map((d) => d.attemptId)).size !== closure.documents.length ||
      accepted.yards.some(
        (entry, index) =>
          entry.code !== PICKAPARTVA_YARD_CODES[index] ||
          (entry.updatedAt !== undefined &&
            (entry.updatedAt < accepted.startedAt || entry.updatedAt > accepted.commitStartedAt)),
      )
    )
      return yield* fail("Pick-A-Part VA archive differs from the accepted ordinary run.");

    const replay = yield* replayPickapartvaCensus(accepted.startedAt, accepted.completedAt).pipe(
      Effect.provideService(PickapartvaDocuments, {
        read: (ordinal, url) =>
          Effect.gen(function* () {
            const input = closure.documents[ordinal];

            if (!input || input.url !== url)
              return yield* fail("Pick-A-Part VA archive is missing an ordered native control.");

            const response = yield* load(input).pipe(
              Effect.mapError(() => fail("Unable to verify a Pick-A-Part VA native response.")),
            );

            if (
              Buffer.byteLength(response.body) !== input.bytes ||
              sha256(response.body) !== input.sha256
            )
              return yield* fail("Pick-A-Part VA archive body differs from its pinned receipt.");

            return response;
          }),
      }),
    );

    const { snapshot } = replay;
    const tallies = Object.values(snapshot.yards);
    const vehicles = snapshot.buckets.flatMap((entry) => entry.vehicles);

    if (
      replay.documents !== closure.documents.length ||
      snapshot.buckets.length !== accepted.pages ||
      vehicles.length !== accepted.unique ||
      tallies.reduce((total, value) => total + value.rejected, 0) !== accepted.rejected ||
      tallies.reduce((total, value) => total + value.duplicates, 0) !== accepted.duplicates ||
      accepted.yards.some((pin) => {
        const vins = vehicles
          .flatMap((vehicle) => (vehicle.locationCode === pin.code ? [vehicle.vin] : []))
          .sort();

        return vins.length !== pin.accepted || sha256(JSON.stringify(vins)) !== pin.vinSha256;
      })
    )
      return yield* fail(
        "Pick-A-Part VA replay differs from the ordinary accounting or per-yard VINs.",
      );

    const yards = replay.yards.map((yard) => {
      const updatedAt = accepted.yards.find((entry) => entry.code === yard.code)?.updatedAt;

      return updatedAt === undefined ? yard : { ...yard, updatedAt };
    });

    const parts = snapshot.buckets.map((bucket, ordinal): CensusPart => ({
      ordinal,
      vehicles: bucket.vehicles,
      observed: [
        ...bucket.vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
        ...(ordinal === 0 ? snapshot.observed : []),
      ],
      yards: ordinal === 0 ? yards : [],
      raw: bucket.accounting.recordsProcessed,
      processed: bucket.accounting.recordsProcessed,
      rejected: bucket.accounting.recordsRejected,
      reportedDuplicates: bucket.accounting.duplicateVehicles,
    }));

    return { parts, snapshotSha256: snapshot.hash };
  });
}
