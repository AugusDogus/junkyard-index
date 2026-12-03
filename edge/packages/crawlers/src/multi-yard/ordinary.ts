import { Effect, Schema } from "effect";
import { BYOT_RUN_REQUESTS, ByotEvidence, replayByot } from "../byot/replay.ts";
import { replayIPullUPull } from "../ipullupull/replay.ts";
import { hashBytes, hashJson, InvalidMultiYardCensus, parseDocument } from "./read.ts";
import { multiYardSources } from "./source.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const uuid = Schema.String.check(Schema.isUUID(4));
const isUuid = Schema.is(uuid);
const numeric = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const clock = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }));

export const MultiYardSource = Schema.Literals(["byot", "ipullupull"]);

export const MultiYardRelease = Schema.Struct({
  source: MultiYardSource,
  day,
  candidateRunId: uuid,
  legacyRunId: uuid,
  manifestSha256: digest,
});

export type MultiYardRelease = typeof MultiYardRelease.Type;

const Batch = Schema.Struct({
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 * 1024 * 1024 })),
});

const Window = Schema.Struct({
  runId: uuid,
  startedAt: clock,
  completedAt: clock,
  pages: numeric,
});

const common = {
  day,
  legacyRunId: uuid,
  sourceRunId: Schema.String,
  startedAt: clock,
  completedAt: clock,
  ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
  predecessor: Schema.Struct({ sourceRunId: Schema.String, publishedAt: clock, accepted: numeric }),
  accepted: numeric,
  processed: numeric,
  rejected: numeric,
  duplicates: numeric,
  snapshotSha256: digest,
  batches: Schema.NonEmptyArray(Batch).check(Schema.isMaxLength(512)),
  windows: Schema.NonEmptyArray(Window).check(Schema.isMaxLength(40)),
};

export const MultiYardManifest = Schema.Union([
  Schema.Struct({ ...common, source: Schema.Literal("byot"), byot: ByotEvidence }),
  Schema.Struct({ ...common, source: Schema.Literal("ipullupull") }),
]);

const Attempt = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(2048)),
  yard: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  sentAt: clock,
  receivedAt: Schema.NullOr(clock),
  finishedAt: Schema.NullOr(clock),
  status: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }))),
  body: Schema.NullOr(
    Schema.Struct({
      text: Schema.NonEmptyString,
      bom: Schema.Boolean,
      bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 * 1024 * 1024 })),
      sha256: digest,
    }),
  ),
});

type Attempt = typeof Attempt.Type;

type Manifest = typeof MultiYardManifest.Type;

export const MAX_MULTI_YARD_MANIFEST_BYTES = 12 * 1024 * 1024;

const parseManifest = Schema.decodeUnknownSync(Schema.fromJsonString(MultiYardManifest));

const parseBatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.NonEmptyArray(Attempt).check(Schema.isMaxLength(7200))),
);

const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const problem = (message: string) => new InvalidMultiYardCensus({ message });

const prefix = (release: MultiYardRelease) =>
  `archive/${release.source}/${release.day}/${release.legacyRunId}/`;

export const multiYardManifestKey = (release: MultiYardRelease) =>
  prefix(release) + "manifest/" + release.manifestSha256;

function validateManifest(release: MultiYardRelease, manifest: Manifest) {
  const { windows, ordinaryClock, predecessor, startedAt, completedAt } = manifest;
  const floor = multiYardSources[release.source].minimum;
  const original = windows[0];
  const winner = windows.at(-1);
  const sweep = manifest.source === "byot" ? manifest.byot.sweepStartedAt : startedAt;

  if (
    release.source !== manifest.source ||
    release.day !== manifest.day ||
    release.legacyRunId !== manifest.legacyRunId ||
    release.candidateRunId === release.legacyRunId ||
    manifest.sourceRunId !== `${manifest.legacyRunId}:${manifest.source}` ||
    predecessor.sourceRunId.slice(36) !== ":" + manifest.source ||
    !isUuid(predecessor.sourceRunId.slice(0, 36)) ||
    predecessor.sourceRunId === manifest.sourceRunId ||
    predecessor.publishedAt >= sweep ||
    new Date(sweep).toISOString().slice(0, 10) !== manifest.day ||
    new Date(startedAt).toISOString().slice(0, 10) !== manifest.day ||
    completedAt > ordinaryClock.publishedAt ||
    ordinaryClock.commitStartedAt < startedAt ||
    ordinaryClock.commitStartedAt > ordinaryClock.publishedAt ||
    predecessor.accepted < floor ||
    manifest.accepted < floor ||
    manifest.accepted < Math.floor(predecessor.accepted / 2) ||
    manifest.processed !== manifest.accepted + manifest.rejected + manifest.duplicates ||
    !winner ||
    winner.runId !== release.legacyRunId ||
    winner.startedAt !== startedAt ||
    winner.completedAt !== completedAt ||
    new Set(windows.map(({ runId }) => runId)).size !== windows.length ||
    windows.some(
      (window, i) =>
        window.pages < 1 ||
        window.startedAt > window.completedAt ||
        (windows[i - 1]?.completedAt ?? 0) > window.startedAt,
    )
  )
    throw Error(
      "Ordinary multi-yard archive has inconsistent publication identity, counts or clocks.",
    );

  if (manifest.source === "byot") {
    if (
      sweep < original.startedAt ||
      completedAt - sweep > 8 * 60 * 60 * 1000 ||
      windows.reduce((sum, window) => sum + window.pages, 0) !== BYOT_RUN_REQUESTS ||
      manifest.byot.priorCounts.reduce((sum, count) => sum + count, 0) !== predecessor.accepted ||
      manifest.byot.yardCounts.reduce((sum, count) => sum + count, 0) !== manifest.accepted
    )
      throw Error("BYOT archive does not cover its entire ordered five-yard sweep.");
  } else if (windows.length !== 1 || winner.pages !== 1) {
    throw Error("iPull-uPull archive does not cover its one accepted atomic checkpoint.");
  }
}

export function replayMultiYardArchive(
  release: MultiYardRelease,
  raw: Uint8Array,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array, InvalidMultiYardCensus>,
) {
  return Effect.gen(function* () {
    if (
      !raw.length ||
      raw.length > MAX_MULTI_YARD_MANIFEST_BYTES ||
      hashBytes(raw) !== release.manifestSha256
    )
      return yield* problem("The sealed multi-yard manifest differs from its approved digest.");

    const manifest = yield* parseDocument(() =>
      parseManifest(utf8(raw), { onExcessProperty: "error" }),
    );

    yield* parseDocument(() => validateManifest(release, manifest));

    const byot = manifest.source === "byot";
    const maxBody = (byot ? 2 : 4) * 1024 * 1024;
    const maxBytes = (byot ? 128 : 64) * 1024 * 1024;
    const maxAttempts = byot ? 7200 : 224;
    let batchIndex = 0;
    let cursor = 0;
    let entries: readonly Attempt[] = [];
    let count = 0;
    let documents = 0;
    let totalBytes = 0;
    let completeAt = 0;
    const yardTraffic = new Map<string, number>();
    const windowDocuments = new Map<string, number>();

    const next = () =>
      Effect.gen(function* () {
        if (cursor === entries.length) {
          const batch = manifest.batches[batchIndex++];

          if (!batch) return null;

          const bytes = yield* read(prefix(release) + "batch/" + batch.sha256, batch.bytes);

          if (bytes.length !== batch.bytes || hashBytes(bytes) !== batch.sha256)
            return yield* problem(
              "A private multi-yard response batch differs from its sealed bytes.",
            );

          entries = yield* parseDocument(() =>
            parseBatch(utf8(bytes), { onExcessProperty: "error" }),
          );
          cursor = 0;
        }

        return entries[cursor++] ?? null;
      });

    const document = (url: string, yard?: string) =>
      Effect.gen(function* () {
        for (;;) {
          const attempt = yield* next();

          if (!attempt || attempt.url !== url || attempt.yard !== (yard ?? null))
            return yield* problem(
              "The retained response does not match the next native route and yard selector.",
            );

          const { sentAt, receivedAt, finishedAt, status, body } = attempt;
          const finished = finishedAt ?? receivedAt ?? sentAt;

          const window = manifest.windows.find(
            ({ startedAt, completedAt }) => startedAt <= sentAt && finished <= completedAt,
          );

          if (
            !window ||
            sentAt < completeAt + (byot ? 2000 : 0) ||
            (status === null) !== (receivedAt === null) ||
            (receivedAt !== null && receivedAt < sentAt) ||
            (finishedAt !== null && (receivedAt === null || finishedAt < receivedAt)) ||
            ++count > maxAttempts
          )
            return yield* problem(
              "Native physical sends exceed their recorded ordinary pacing or attempt window.",
            );

          completeAt = finished;

          const key = yard ?? "host-only";
          yardTraffic.set(key, (yardTraffic.get(key) ?? 0) + 1);

          if (!body) {
            if (status === 200)
              return yield* problem("An ordinary HTTP 200 has no complete input bytes.");

            continue;
          }

          const bytes = Buffer.from((body.bom ? "\ufeff" : "") + body.text);
          totalBytes += bytes.length;

          if (
            status !== 200 ||
            finishedAt === null ||
            bytes.length !== body.bytes ||
            body.bytes > maxBody ||
            totalBytes > maxBytes ||
            hashBytes(bytes) !== body.sha256
          )
            return yield* problem(
              "Native response differs from its original UTF-8 bytes or body budget.",
            );

          documents++;
          windowDocuments.set(window.runId, (windowDocuments.get(window.runId) ?? 0) + 1);

          return body.text;
        }
      });

    const snapshot = yield* manifest.source === "byot"
      ? replayByot(manifest.byot, document)
      : replayIPullUPull(document);

    if ((yield* next()) !== null)
      return yield* problem("Winning archive still has unconsumed physical requests.");

    const membership = snapshot.vehicles
      .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
      .sort();

    const observed = [...new Set(snapshot.observedVins)].sort();
    const accounting = snapshot.accounting;

    if (
      (byot && manifest.windows.some(({ runId, pages }) => windowDocuments.get(runId) !== pages)) ||
      snapshot.vehicles.length !== manifest.accepted ||
      accounting.raw - accounting.excluded !== manifest.processed ||
      accounting.rejected !== manifest.rejected ||
      accounting.duplicates !== manifest.duplicates ||
      hashJson([membership, observed]) !== manifest.snapshotSha256
    )
      return yield* problem(
        "Native replay differs from the winning ordinary inventory and presence.",
      );

    return {
      manifest,
      snapshot,
      evidence: {
        attempts: count,
        documents,
        bytes: totalBytes,
        requestsByYard: Object.fromEntries(yardTraffic),
      },
    };
  });
}

export { InvalidMultiYardCensus };
