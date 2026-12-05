import { Effect, Schema, Stream } from "effect";
import {
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
  ordinarySha256,
} from "../ordinary-document.ts";
import { VINPLUS_API } from "../vinplus/roster.ts";
import { InvalidLittletonCensus, replayLittletonCensus, type LittletonDocument } from "./census.ts";
import { LittletonManifest, LittletonRelease } from "./manifest.ts";
import { LITTLETON_ORIGIN, LITTLETON_INVENTORY_URL } from "./yard.ts";

export { LittletonRelease, InvalidLittletonCensus };

export const maxLittletonManifestBytes = 8 * 1024 * 1024;

export const littletonManifestKey = (release: LittletonRelease) =>
  ordinaryArchivePrefix("littleton", release) + "manifest/" + release.manifestSha256;

const invalid = (message: string) => new InvalidLittletonCensus({ message });
const text = (raw: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(raw);

const controls = [
  LITTLETON_ORIGIN + "/",
  LITTLETON_INVENTORY_URL,
  VINPLUS_API + "/api/yard-info/littleton",
  VINPLUS_API + "/api/analytics/year-distribution?yard_id=littleton_u_pull_it",
] as const;

const emptyBody = ordinarySha256("");

type Chunk = LittletonManifest["checkpoints"][number];

type ReadBody = (key: string, size: number) => Effect.Effect<Uint8Array, InvalidLittletonCensus>;

function readChunk(chunk: Chunk, terminal: boolean, prefix: string, read: ReadBody) {
  return Effect.gen(function* () {
    let index = 0;

    const get = (url: string, method: "GET" | "POST") =>
      Effect.gen(function* () {
        const doc = chunk.documents[index++];

        if (
          !doc ||
          doc.url !== url ||
          doc.method !== method ||
          (method === "GET" && doc.requestSha256 !== emptyBody)
        )
          return yield* invalid(
            "Littleton archive is missing the expected request in its original order.",
          );

        const bytes = yield* read(prefix + ordinaryDocumentPath(doc), doc.bytes);

        if (bytes.length !== doc.bytes || ordinarySha256(bytes) !== doc.sha256)
          return yield* invalid(
            "Littleton response length or SHA-256 differs from its sealed receipt.",
          );

        const body = yield* Effect.try({
          try: () => text(bytes),
          catch: () => invalid("Littleton response contains invalid UTF-8."),
        });

        return { body, requestSha256: doc.requestSha256 };
      });

    const context = () =>
      Effect.gen(function* () {
        const owner = yield* get(controls[0], "GET");
        const inventory = yield* get(controls[1], "GET");
        const config = yield* get(controls[2], "GET");
        const analytics = yield* get(controls[3], "GET");

        return {
          owner: owner.body,
          inventory: inventory.body,
          config: config.body,
          analytics: analytics.body,
        };
      });

    const result: LittletonDocument[] = [{ kind: "opening", controls: yield* context() }];

    for (let page = chunk.pagesBefore; page < chunk.pagesAfter; page++)
      result.push({ kind: "search", ...(yield* get(VINPLUS_API + "/searchVehicleHttp", "POST")) });

    if (terminal) result.push({ kind: "closing", controls: yield* context() });

    return result;
  });
}

function verifyChain(manifest: LittletonManifest) {
  const steps = new Set<string>();
  let pages = 0;
  let last = manifest.startedAt;
  let cursor = ordinarySha256(JSON.stringify({ phase: "start" }));

  for (const [index, chunk] of manifest.checkpoints.entries()) {
    const size = chunk.pagesAfter - pages;
    const terminal = index === manifest.checkpoints.length - 1;

    if (
      steps.has(chunk.stepId) ||
      chunk.pagesBefore !== pages ||
      chunk.beforeSha256 !== cursor ||
      size < 1 ||
      size > 32 ||
      chunk.documents.length !== size + (terminal ? 8 : 4)
    )
      return false;
    steps.add(chunk.stepId);
    let bytes = 0;

    for (const doc of chunk.documents) {
      if (doc.sentAt < last || doc.receivedAt < doc.sentAt || doc.finishedAt < doc.receivedAt)
        return false;
      bytes += doc.bytes;
      last = doc.finishedAt;
    }

    if (bytes > 16 * 1024 * 1024) return false;
    cursor = chunk.afterSha256;
    pages = chunk.pagesAfter;
  }

  return (
    pages === manifest.pages &&
    last <= manifest.completedAt &&
    cursor === ordinarySha256(JSON.stringify({ phase: "complete" }))
  );
}

export function replayLittletonArchive(release: LittletonRelease, raw: Uint8Array, read: ReadBody) {
  return Effect.gen(function* () {
    yield* Schema.decodeUnknownEffect(LittletonRelease)(release, {
      onExcessProperty: "error",
    });

    if (
      !raw.length ||
      raw.length > maxLittletonManifestBytes ||
      ordinarySha256(raw) !== release.manifestSha256
    )
      return yield* invalid("Littleton manifest differs from its bounded release digest.");

    const manifest = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(Schema.fromJsonString(LittletonManifest))(text(raw), {
          onExcessProperty: "error",
        }),
      catch: () => invalid("Littleton archive manifest fields or encoding are invalid."),
    });

    const { startedAt, completedAt, ordinaryClock, previous } = manifest;

    if (
      manifest.workflowId !== release.workflowId ||
      manifest.deploymentId !== release.deploymentId ||
      manifest.legacyRunId !== release.legacyRunId ||
      manifest.sourceRunId !== release.legacyRunId + ":littleton" ||
      manifest.day !== release.day ||
      manifest.candidateRunId !== release.candidateRunId ||
      release.legacyRunId === release.candidateRunId ||
      previous.runId === release.legacyRunId ||
      previous.runId === release.candidateRunId ||
      new Date(startedAt).toISOString().slice(0, 10) !== release.day ||
      previous.publishedAt >= startedAt ||
      previous.accepted < 359 ||
      completedAt < startedAt ||
      ordinaryClock.commitStartedAt < completedAt ||
      ordinaryClock.publishedAt < ordinaryClock.commitStartedAt ||
      !verifyChain(manifest)
    )
      return yield* invalid(
        "Littleton run identity, predecessor, clock or winning checkpoint chain differs from the seal.",
      );

    const prefix = ordinaryArchivePrefix("littleton", release);

    const documents = Stream.fromIterable(manifest.checkpoints.entries()).pipe(
      Stream.flatMap(([index, chunk]) =>
        Stream.fromIterableEffect(
          readChunk(chunk, index === manifest.checkpoints.length - 1, prefix, read),
        ),
      ),
    );

    const result = yield* replayLittletonCensus(documents);

    const fields = [...result.vehicles]
      .sort((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0))
      .map((v) =>
        Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      );

    if (
      result.queries !== manifest.pages ||
      result.vehicles.length !== manifest.accepted ||
      result.accounting.recordsProcessed !== manifest.recordsProcessed ||
      result.accounting.recordsExcluded !== manifest.recordsExcluded ||
      result.accounting.recordsRejected !== manifest.recordsRejected ||
      ordinarySha256(JSON.stringify(fields)) !== manifest.vehiclesSha256 ||
      result.checkpoints.length !== manifest.checkpoints.length ||
      result.checkpoints.some(
        (c, i) =>
          c.afterSha256 !== manifest.checkpoints[i]?.afterSha256 ||
          c.pagesAfter !== manifest.checkpoints[i]?.pagesAfter ||
          c.snapshotSha256 !== manifest.checkpoints[i]?.snapshotSha256,
      )
    )
      return yield* invalid(
        "Littleton native replay differs from the accepted rows, counts or per-chunk membership.",
      );

    return { result, manifest };
  });
}
