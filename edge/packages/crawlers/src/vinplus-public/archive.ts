import { createHash } from "node:crypto";
import { Effect, Match, Schema } from "effect";
import {
  check,
  InvalidPublicVinplusCensus,
  type ReadControl,
  type ReadCheckpoint,
  type ReplayMembership,
} from "./controls.ts";
import { readJolietCensus } from "./joliet-census.ts";
import { readUwrenchCensus } from "./uwrench-census.ts";
import { readPickersCensus } from "./pickers-census.ts";
import { readPipesCensus } from "./pipes-census.ts";

export { InvalidPublicVinplusCensus } from "./controls.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const runId = Schema.String.check(Schema.isUUID(4));
const clock = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }));
const count = Schema.Natural;
const source = Schema.Literals(["joliet", "pickers", "pipes", "uwrench"]);
const clockPair = Schema.Struct({ commitStartedAt: clock, publishedAt: clock });

const receipt = Schema.Struct({
  target: Schema.NonEmptyString,
  method: Schema.Literals(["GET", "POST"]),
  requestSha256: digest,
  status: Schema.Literal(200),
  sentAt: clock,
  receivedAt: clock,
  finishedAt: clock,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 * 1024 * 1024 })),
  sha256: digest,
});

const checkpoint = Schema.Struct({
  beforeSha256: digest,
  afterSha256: digest,
  pagesBefore: count,
  pagesAfter: count,
  snapshotSha256: digest,
  documents: count,
});

export const PublicVinplusRelease = Schema.Struct({ source, day, runId, closureSha256: digest });

const manifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    source,
    day,
    runId,
    startedAt: clock,
    sourceStartedAt: clock,
    completedAt: clock,
    ordinaryClock: clockPair,
    winningCheckpoint: Schema.Struct({
      startSha256: digest,
      terminalSha256: digest,
      snapshotSha256: digest,
    }),
    checkpoints: Schema.Array(checkpoint).check(Schema.isBetweenLength(1, 2000)),
    expected: Schema.Struct({
      pages: count,
      accepted: count,
      processed: count,
      rejected: count,
      duplicates: count,
    }),
    responses: Schema.Array(receipt).check(Schema.isBetweenLength(1, 8000)),
  }),
);

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const fail = (message: string) => new InvalidPublicVinplusCensus({ message });

const decode = (raw: Uint8Array) =>
  check(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));

type Manifest = typeof manifest.Type;

function validateCheckpoints(sealed: Manifest) {
  const { startSha256, terminalSha256, snapshotSha256 } = sealed.winningCheckpoint;
  const seen = new Set([startSha256]);
  let cursor = startSha256;
  let pages = 0;
  let documents = 0;
  const empty = snapshotDigest({ vehicles: [], observedVins: [] });

  for (const [index, step] of sealed.checkpoints.entries()) {
    if (
      step.beforeSha256 !== cursor ||
      seen.has(step.afterSha256) ||
      (sealed.source === "pipes" &&
        index + 1 < sealed.checkpoints.length &&
        step.snapshotSha256 !== empty) ||
      step.pagesBefore !== pages ||
      step.pagesAfter <= pages ||
      (sealed.source === "pipes"
        ? step.documents !== step.pagesAfter - pages
        : step.documents <= step.pagesAfter - pages)
    )
      return false;
    cursor = step.afterSha256;
    seen.add(cursor);
    pages = step.pagesAfter;
    documents += step.documents;
  }

  return (
    cursor === terminalSha256 &&
    sealed.checkpoints.at(-1)?.snapshotSha256 === snapshotSha256 &&
    pages === sealed.expected.pages &&
    documents === sealed.responses.length
  );
}

function snapshotDigest(result: ReplayMembership) {
  const membership = result.vehicles
    .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
    .sort();

  return hash(JSON.stringify([membership, [...new Set(result.observedVins)].sort()]));
}

export function replayPublicVinplusArchive(
  release: typeof PublicVinplusRelease.Type,
  raw: Uint8Array,
  readBody: (
    sha256: string,
    maximumBytes: number,
  ) => Effect.Effect<Uint8Array, InvalidPublicVinplusCensus>,
) {
  return Effect.gen(function* () {
    if (raw.length > 4 * 1024 * 1024 || hash(raw) !== release.closureSha256)
      return yield* fail("Public VinPlus archive manifest differs from its approved digest.");

    const sealed = yield* Schema.decodeUnknownEffect(manifest)(yield* decode(raw), {
      onExcessProperty: "error",
    });

    const { responses, startedAt, sourceStartedAt, completedAt, ordinaryClock, expected } = sealed;

    if (
      sealed.source !== release.source ||
      sealed.day !== release.day ||
      sealed.runId !== release.runId ||
      utcDay(startedAt) !== sealed.day ||
      startedAt > sourceStartedAt ||
      sourceStartedAt > completedAt ||
      startedAt > ordinaryClock.commitStartedAt ||
      Math.max(ordinaryClock.commitStartedAt, completedAt) > ordinaryClock.publishedAt ||
      expected.accepted + expected.rejected + expected.duplicates !== expected.processed ||
      !validateCheckpoints(sealed)
    )
      return yield* fail(
        "Public VinPlus archive does not match the approved source, accepted checkpoint or publication clocks.",
      );

    let ordinal = 0;
    let bytesRead = 0;
    let cachedBytes = 0;
    const cachedBodies = new Map<string, Uint8Array>();

    const read: ReadControl = (control) =>
      Effect.gen(function* () {
        const item = responses[ordinal++];
        const requestSha256 = hash(control.method === "POST" ? control.body : "");

        if (
          !item ||
          item.target !== control.target ||
          item.method !== control.method ||
          item.requestSha256 !== requestSha256 ||
          item.sentAt < sourceStartedAt ||
          item.receivedAt < item.sentAt ||
          item.finishedAt < item.receivedAt ||
          item.finishedAt > completedAt ||
          utcDay(item.finishedAt) !== sealed.day
        )
          return yield* fail(
            "Public VinPlus receipt differs from the next source-owned wire control.",
          );

        bytesRead += item.bytes;

        if (bytesRead > (release.source === "pipes" ? 32 : 256) * 1024 * 1024)
          return yield* fail(
            "Public VinPlus parser input exceeds the certified replay byte budget.",
          );
        const cached = cachedBodies.get(item.sha256);
        const bytes = cached ?? (yield* readBody(item.sha256, item.bytes));

        if (bytes.length !== item.bytes || hash(bytes) !== item.sha256)
          return yield* fail("Public VinPlus body length or digest differs from the receipt.");

        if (!cached && cachedBytes + bytes.length <= 8 * 1024 * 1024) {
          cachedBodies.set(item.sha256, bytes);
          cachedBytes += bytes.length;
        }

        return yield* decode(bytes);
      });

    let end = 0;

    const steps: ReadCheckpoint[] = sealed.checkpoints.map((step) => {
      const start = end;
      end += step.documents;
      const bound = end;

      const readWithin: ReadControl = (control) =>
        ordinal >= start && ordinal < bound
          ? read(control)
          : Effect.fail(fail("Public VinPlus archive is missing required checkpoint controls."));

      return {
        pages: step.pagesAfter - step.pagesBefore,
        read: readWithin,
        verify: (result) =>
          ordinal === bound && snapshotDigest(result) === step.snapshotSha256
            ? Effect.void
            : Effect.fail(
                fail(
                  "Public VinPlus checkpoint differs from its replayed membership or control coverage.",
                ),
              ),
      };
    });

    const result = yield* Match.value(release.source).pipe(
      Match.when("pipes", () =>
        readPipesCensus(read).pipe(
          Effect.catchTag("PipesInventoryLag", (lag) => Effect.fail(fail(lag.message))),
        ),
      ),
      Match.when("joliet", () => readJolietCensus(steps)),
      Match.when("uwrench", () => readUwrenchCensus(steps)),
      Match.when("pickers", () => readPickersCensus(steps)),
      Match.exhaustive,
    );

    if (
      ordinal !== responses.length ||
      result.accounting.accepted !== expected.accepted ||
      result.accounting.processed !== expected.processed ||
      result.accounting.rejected !== expected.rejected ||
      result.accounting.duplicates !== expected.duplicates ||
      (release.source === "pipes" &&
        snapshotDigest(result) !== sealed.winningCheckpoint.snapshotSha256)
    )
      return yield* fail(
        "Public VinPlus candidate does not reproduce the winning source accounting and membership.",
      );

    return { ...result, startedAt, ordinaryClock, pages: expected.pages, documents: ordinal };
  });
}
