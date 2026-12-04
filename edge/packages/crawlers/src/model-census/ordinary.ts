import { createHash } from "node:crypto";
import { Effect, Match, Schema } from "effect";
import {
  PriorCityMotors,
  PriorSix03,
  replayCityMotors,
  replaySix03,
} from "./browser-donor-replay.ts";
import { citymotorsCatalogPage } from "./citymotors-yard-metadata.ts";
import { DentonClosingEvidence, replayDentonModels } from "./denton-replay.ts";
import { replayDirectModels } from "./direct.ts";
import { OemClosingEvidence, replayOemModels } from "./oem-replay.ts";
import { DirectModelSource, modelCensusSources, StandardDirectModelSource } from "./source.ts";
import {
  InvalidModelCensus,
  modelDigest,
  PriorModelCensus,
  verifyModelDocument,
} from "./full-read.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const clock = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const url = Schema.String.check(Schema.isMaxLength(1500));

export const DirectModelRelease = Schema.Struct({
  source: DirectModelSource,
  day,
  legacyRunId: uuid,
  candidateRunId: uuid,
  manifestSha256: sha256,
});

export type DirectModelRelease = typeof DirectModelRelease.Type;

const document = Schema.Struct({
  url,
  sentAt: clock,
  receivedAt: clock,
  finishedAt: clock,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 * 1024 * 1024 })),
  sha256,
  redirectTarget: Schema.optionalKey(url),
});

const attempt = Schema.Struct({
  url,
  sentAt: clock,
  receivedAt: Schema.NullOr(clock),
  finishedAt: Schema.NullOr(clock),
  status: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }))),
  bodySha256: Schema.NullOr(sha256),
  browser: Schema.optionalKey(
    Schema.Struct({
      requestId: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
      mimeType: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
    }),
  ),
});

const manifestFields = {
  day,
  legacyRunId: uuid,
  sourceRunId: Schema.String,
  startedAt: clock,
  completedAt: clock,
  ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
  predecessor: Schema.Struct({
    runId: uuid,
    sourceRunId: Schema.String,
    publishedAt: clock,
    accepted: count,
  }),
  modelSha256: sha256,
  membershipSha256: sha256,
  accepted: count,
  processed: count,
  rejected: count,
  duplicates: count,
  documents: Schema.NonEmptyArray(document).check(Schema.isMaxLength(2048)),
  attempts: Schema.NonEmptyArray(attempt).check(Schema.isMaxLength(2048)),
};

export const DirectModelManifest = Schema.Union([
  Schema.Struct({
    ...manifestFields,
    source: StandardDirectModelSource,
    previous: PriorModelCensus,
  }),
  Schema.Struct({
    ...manifestFields,
    source: Schema.Literal("oem"),
    previous: PriorModelCensus,
    oem: OemClosingEvidence,
  }),
  Schema.Struct({
    ...manifestFields,
    source: Schema.Literal("denton"),
    previous: PriorModelCensus,
    denton: DentonClosingEvidence,
  }),
  Schema.Struct({
    ...manifestFields,
    source: Schema.Literal("citymotors"),
    previous: PriorCityMotors,
  }),
  Schema.Struct({ ...manifestFields, source: Schema.Literal("six03"), previous: PriorSix03 }),
]);

export const maxModelManifestBytes = 2 * 1024 * 1024;
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const decode = (data: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(data);
const problem = (message: string) => new InvalidModelCensus({ message });

const base = (release: DirectModelRelease) =>
  `archive/${release.source}/${release.day}/${release.legacyRunId}/`;

export const modelManifestKey = (release: DirectModelRelease) =>
  base(release) + "manifest/" + release.manifestSha256;

const manifestJson = Schema.decodeUnknownSync(Schema.fromJsonString(DirectModelManifest));

function ownedTarget(target: string, origin: string, source: DirectModelRelease["source"]) {
  const value = URL.parse(target);

  return (
    value?.href === target &&
    value.origin === origin &&
    (!value.search || (source === "citymotors" && citymotorsCatalogPage(target) !== null)) &&
    !value.hash &&
    !value.username &&
    !value.password
  );
}

function witnessManifest(manifest: typeof DirectModelManifest.Type) {
  const limit = modelCensusSources[manifest.source];
  const browserSource = manifest.source === "citymotors" || manifest.source === "six03";
  const requestIds = new Set<string>();
  let closedAt = 0;
  let ordinal = 0;
  let totalBytes = 0;

  for (const claim of manifest.attempts) {
    const { sentAt, receivedAt, finishedAt, status, bodySha256, browser } = claim;

    if (
      !ownedTarget(claim.url, limit.origin, manifest.source) ||
      (browserSource && (status !== null) !== (browser !== undefined)) ||
      (!browserSource && browser !== undefined) ||
      (browser !== undefined && requestIds.has(browser.requestId)) ||
      sentAt < manifest.startedAt ||
      sentAt > manifest.completedAt ||
      sentAt < closedAt + limit.gap ||
      (receivedAt === null) !== (status === null) ||
      (receivedAt !== null && receivedAt < sentAt) ||
      (finishedAt !== null && (receivedAt === null || finishedAt < receivedAt)) ||
      (finishedAt ?? receivedAt ?? sentAt) > manifest.completedAt
    )
      throw Error(
        "The ordinary source physical clocks, origin or pacing differ from the reviewed contract.",
      );

    closedAt = finishedAt ?? receivedAt ?? sentAt;

    if (browser) requestIds.add(browser.requestId);

    if (bodySha256 === null) {
      if (status === 200) throw Error("An ordinary HTTP 200 is missing its original parser body.");
      continue;
    }

    const document = manifest.documents[ordinal++];

    const redirect =
      manifest.source === "denton" &&
      !claim.url.endsWith("/") &&
      document?.redirectTarget === claim.url + "/";

    if (
      !document ||
      (browserSource && browser?.mimeType !== "text/html") ||
      (redirect
        ? status !== 301
        : status !== 200 || document.redirectTarget !== undefined || document.bytes === 0) ||
      document.url !== claim.url ||
      document.sha256 !== bodySha256 ||
      document.sentAt !== sentAt ||
      document.receivedAt !== receivedAt ||
      document.finishedAt !== finishedAt ||
      document.bytes > limit.bytes
    )
      throw Error("The archived model document disagrees with its winning physical response.");

    totalBytes += document.bytes;
  }

  if (
    ((manifest.source === "central" ||
      manifest.source === "oem" ||
      manifest.source === "denton" ||
      manifest.source === "six03") &&
      manifest.attempts.length !== ordinal) ||
    ordinal !== manifest.documents.length ||
    ordinal > limit.requests ||
    totalBytes > limit.totalBytes
  )
    throw Error("The ordinary source archive has missing responses or exceeds its source budget.");

  return totalBytes;
}

export function replayDirectModelArchive(
  release: DirectModelRelease,
  raw: Uint8Array,
  read: (key: string, expectedBytes: number) => Effect.Effect<Uint8Array, InvalidModelCensus>,
) {
  return Effect.gen(function* () {
    if (!raw.length || raw.length > maxModelManifestBytes || digest(raw) !== release.manifestSha256)
      return yield* problem("Model census manifest differs from the sealed size or digest.");

    const manifest = yield* verifyModelDocument(() =>
      manifestJson(decode(raw), { onExcessProperty: "error" }),
    );

    const { predecessor, ordinaryClock, sourceRunId, startedAt, completedAt, previous, accepted } =
      manifest;

    const today = Math.floor(startedAt / 86_400_000);
    const rules = modelCensusSources[release.source];

    if (
      release.source !== manifest.source ||
      release.day !== manifest.day ||
      release.legacyRunId !== manifest.legacyRunId ||
      release.candidateRunId === release.legacyRunId ||
      sourceRunId !== `${manifest.legacyRunId}:${manifest.source}` ||
      predecessor.sourceRunId !== `${predecessor.runId}:${manifest.source}` ||
      predecessor.runId === manifest.legacyRunId ||
      predecessor.publishedAt >= startedAt ||
      predecessor.accepted < rules.minimum ||
      startedAt > completedAt ||
      completedAt > ordinaryClock.publishedAt ||
      ordinaryClock.commitStartedAt < startedAt ||
      ordinaryClock.commitStartedAt > ordinaryClock.publishedAt ||
      new Date(startedAt).toISOString().slice(0, 10) !== manifest.day ||
      previous.day > today ||
      accepted < rules.minimum ||
      accepted <
        (manifest.source === "denton"
          ? Math.floor(predecessor.accepted / 2)
          : predecessor.accepted / 2) ||
      accepted + manifest.rejected + manifest.duplicates !== manifest.processed
    )
      return yield* problem(
        "The published model census differs from its approved source, prior, clocks or counts.",
      );

    const totalBytes = yield* verifyModelDocument(() => witnessManifest(manifest));
    let cursor = 0;

    const readPhysical = (url: string) =>
      Effect.gen(function* () {
        const receipt = manifest.documents[cursor++];

        if (!receipt || url !== receipt.url)
          return yield* problem(
            "The ordinary archive does not follow its original source-specific model graph.",
          );

        const raw = yield* read(base(release) + "document/" + receipt.sha256, receipt.bytes);

        if (raw.length !== receipt.bytes || digest(raw) !== receipt.sha256)
          return yield* problem(
            "Native model response bytes differ from the physical document receipt.",
          );

        const body = yield* verifyModelDocument(() => decode(raw));

        return { body, bytes: receipt.bytes, redirectTarget: receipt.redirectTarget };
      });

    const readDocument = (url: string) => readPhysical(url).pipe(Effect.map(({ body }) => body));

    const snapshot = yield* Match.value(manifest).pipe(
      Match.when({ source: "denton" }, ({ previous, denton }) =>
        replayDentonModels(previous, today, readPhysical, denton),
      ),
      Match.when({ source: "oem" }, ({ previous, oem }) =>
        replayOemModels(previous, today, readDocument, oem),
      ),
      Match.when({ source: "citymotors" }, ({ previous }) =>
        replayCityMotors(previous, today, readDocument),
      ),
      Match.when({ source: "six03" }, ({ previous }) => replaySix03(previous, today, readDocument)),
      Match.orElse(({ source, previous }) =>
        replayDirectModels[source](previous, today, readDocument),
      ),
    );

    const membership = snapshot.vehicles
      .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
      .sort();

    const observed = [...new Set(snapshot.observedVins)].sort();

    if (
      cursor !== manifest.documents.length ||
      snapshot.fingerprint !== manifest.modelSha256 ||
      snapshot.vehicles.length !== manifest.accepted ||
      snapshot.accounting.recordsProcessed !== manifest.processed ||
      snapshot.accounting.recordsRejected !== manifest.rejected ||
      snapshot.accounting.duplicateVehicles !== manifest.duplicates ||
      modelDigest([membership, observed]) !== manifest.membershipSha256
    )
      return yield* problem(
        "Native response replay disagrees with the winning ordinary model and inventory fingerprints.",
      );

    return {
      manifest,
      snapshot,
      evidence: { documents: cursor, physicalAttempts: manifest.attempts.length, totalBytes },
    };
  });
}

export { InvalidModelCensus };
