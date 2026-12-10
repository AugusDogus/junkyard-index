import { sha256 } from "../native-archive/body.ts";

export { sha256 } from "../native-archive/body.ts";

import { Effect, Schema } from "effect";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const uuid = Schema.String.check(Schema.isUUID(4));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(2_147_483_647));
const timestamp = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const location = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }));
const code = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}$/u));
const identity = { version: Schema.Literal(1), source: Schema.Literal("row52"), day, runId: uuid };

const strictlyIncreasing = (ids: readonly number[]) =>
  ids.every((id, index) => index === 0 || id > (ids[index - 1] ?? id));

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

const cursor = Schema.Struct({
  afterLocationId: count,
  locationIds: Schema.Array(location).check(
    Schema.isMaxLength(19),
    Schema.makeFilter(strictlyIncreasing),
  ),
  skip: count,
});

export const DayHead = Schema.Struct({ ...identity, manifestSha256: digest });

export const Row52Manifest = Schema.Struct({
  ...identity,
  sourceRunId: Schema.NonEmptyString,
  trafficSha256: digest,
  startedAt: timestamp,
  commitStartedAt: timestamp,
  publishedAt: timestamp,
  prior: Schema.Struct({ runId: uuid, publishedAt: timestamp, accepted: count }),
  counts: Schema.Struct({
    pages: count,
    processed: count,
    rejected: count,
    duplicates: count,
    unique: count,
  }),
  yards: Schema.NonEmptyArray(
    Schema.Struct({
      code,
      disposition: Schema.Literals(["accepted", "preserved"]),
      accepted: count,
      presentVinSha256: digest,
    }),
  ),
  chunks: Schema.NonEmptyArray(digest).check(Schema.isMaxLength(4096), Schema.makeFilter(unique)),
});

const document = Schema.Struct({
  kind: Schema.Literals(["directory", "vehicles"]),
  stack: Schema.Literal("vercel"),
  mode: Schema.Literals(["observed", "admitted"]),
  attemptId: uuid,
  logicalKeySha256: digest,
  url: Schema.NonEmptyString.check(Schema.isMaxLength(8192)),
  localYards: Schema.Array(code).check(Schema.isMaxLength(19), Schema.makeFilter(unique)),
  receivedAt: timestamp,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 * 1024 * 1024 })),
  sha256: digest,
});

export const Row52Checkpoint = Schema.Struct({
  ...identity,
  ordinal: count,
  previous: Schema.NullOr(digest),
  before: cursor,
  after: cursor,
  status: Schema.Literals(["complete", "paused"]),
  excludedLocationIds: Schema.Array(location).check(Schema.makeFilter(strictlyIncreasing)),
  documents: Schema.NonEmptyArray(document).check(Schema.isMaxLength(64)),
  snapshotSha256: digest,
  pages: count,
  processed: count,
  unique: count,
  rejected: count,
  duplicates: count,
  yards: Schema.Array(code).check(Schema.makeFilter(unique)),
});

export type Row52Manifest = typeof Row52Manifest.Type;

export type Row52Checkpoint = typeof Row52Checkpoint.Type;

export type Row52Read = typeof document.Type;

export type Row52Cursor = typeof cursor.Type;

class Row52DayError extends Schema.TaggedError<Row52DayError>()("Row52DayError", {
  message: Schema.String,
}) {}

export const refuse = (message: string) => new Row52DayError({ message });

export const emptyRequestSha256 = sha256("");

export function row52LogicalKey(runId: string, before: Row52Cursor, index: number, url: string) {
  return sha256(
    JSON.stringify([
      "row52/v1",
      runId,
      before.afterLocationId,
      before.locationIds,
      before.skip,
      index,
      new URL(url).href,
    ]),
  );
}

export function sameCursor(a: Row52Cursor, b: Row52Cursor) {
  return (
    a.afterLocationId === b.afterLocationId &&
    a.skip === b.skip &&
    a.locationIds.length === b.locationIds.length &&
    a.locationIds.every((id, i) => id === b.locationIds[i])
  );
}

export function verifyManifest(head: typeof DayHead.Type, manifest: Row52Manifest) {
  const { startedAt, publishedAt, counts, prior, yards } = manifest;
  const accepted = yards.filter((yard) => yard.disposition === "accepted");

  if (
    manifest.day !== head.day ||
    manifest.runId !== head.runId ||
    new Date(startedAt).toISOString().slice(0, 10) !== head.day ||
    manifest.commitStartedAt < startedAt ||
    publishedAt < manifest.commitStartedAt ||
    prior.publishedAt >= startedAt ||
    !prior.accepted ||
    !counts.unique ||
    manifest.sourceRunId !== manifest.runId + ":row52" ||
    counts.processed !== counts.unique + counts.rejected + counts.duplicates ||
    counts.processed < counts.unique ||
    !unique(yards.map((y) => y.code)) ||
    accepted.reduce((total, yard) => total + yard.accepted, 0) !== counts.unique
  )
    return Effect.fail(
      refuse(
        "The accepted Row52 manifest disagrees with its UTC run, previous publication, yard counts or winning checkpoints.",
      ),
    );

  return Effect.void;
}

export function verifyCheckpoint(
  manifest: Row52Manifest,
  checkpoint: Row52Checkpoint,
  index: number,
  before: Row52Cursor,
) {
  const { documents } = checkpoint;

  if (
    checkpoint.day !== manifest.day ||
    checkpoint.runId !== manifest.runId ||
    checkpoint.ordinal !== index ||
    checkpoint.previous !== (manifest.chunks[index - 1] ?? null) ||
    !sameCursor(checkpoint.before, before) ||
    checkpoint.status !== (index === manifest.chunks.length - 1 ? "complete" : "paused") ||
    !unique(documents.map((d) => d.attemptId)) ||
    documents.some((item, position) => {
      const url = URL.parse(item.url);

      return (
        !url ||
        url.origin !== "https://api.row52.com" ||
        url.username ||
        url.password ||
        url.hash ||
        item.receivedAt < manifest.startedAt ||
        item.receivedAt > manifest.publishedAt ||
        item.logicalKeySha256 !== row52LogicalKey(manifest.runId, before, position, item.url)
      );
    })
  )
    return Effect.fail(
      refuse(
        "A Row52 checkpoint has a conflicting identity, cursor, terminal status or physical request lineage.",
      ),
    );

  return Effect.void;
}
