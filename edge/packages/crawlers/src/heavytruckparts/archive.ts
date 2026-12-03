import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { readMarketplaceCensus } from "./marketplace-census.ts";
import { readDutchersCensus } from "./dutchers-census.ts";
import { readCstruckCensus } from "./cstruck-census.ts";
import { CSTRUCK_MAX_BYTES } from "./cstruck-yard.ts";
import { checkTruckCensus, InvalidTruckCensus } from "./failure.ts";
import { heavyTruckPartsHash } from "./html.ts";

export { InvalidTruckCensus } from "./failure.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const runId = Schema.String.check(Schema.isUUID(4));
const clock = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }));
const source = Schema.Literals(["cstruck", "dutchers", "heavytruckparts"]);

const census = {
  cstruck: readCstruckCensus,
  dutchers: readDutchersCensus,
  heavytruckparts: readMarketplaceCensus,
};

const body = Schema.Struct({
  target: Schema.String.check(Schema.isMaxLength(400)),
  status: Schema.Literal(200),
  sentAt: clock,
  receivedAt: clock,
  finishedAt: clock,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: CSTRUCK_MAX_BYTES })),
  sha256: digest,
});

export const TruckRelease = Schema.Struct({ source, day, runId, closureSha256: digest });

const manifest = Schema.fromJsonString(
  Schema.Struct({
    source,
    day,
    runId,
    startedAt: clock,
    sourceStartedAt: clock,
    completedAt: clock,
    ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
    winningCheckpoint: Schema.Struct({
      startSha256: digest,
      terminalSha256: digest,
      snapshotSha256: digest,
    }),
    expected: Schema.Struct({
      accepted: Schema.Natural,
      processed: Schema.Natural,
      rejected: Schema.Natural,
      duplicates: Schema.Natural,
    }),
    responses: Schema.Array(body).check(Schema.isBetweenLength(1, 600)),
  }),
);

const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const fail = (message: string) => new InvalidTruckCensus({ message });

function decode(bytes: Uint8Array) {
  return checkTruckCensus(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  );
}

export function replayTruckArchive(
  release: typeof TruckRelease.Type,
  manifestBytes: Uint8Array,
  readBody: (sha256: string, maximumBytes: number) => Effect.Effect<Uint8Array, InvalidTruckCensus>,
) {
  return Effect.gen(function* () {
    if (manifestBytes.length > 512 * 1024 || hash(manifestBytes) !== release.closureSha256)
      return yield* fail("Truck receipt manifest differs from its approved digest.");

    const sealed = yield* Schema.decodeUnknownEffect(manifest)(yield* decode(manifestBytes), {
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
      sealed.winningCheckpoint.startSha256 === sealed.winningCheckpoint.terminalSha256 ||
      expected.accepted + expected.rejected + expected.duplicates !== expected.processed
    )
      return yield* fail(
        "Truck receipt manifest does not match the approved source, run or publication clock.",
      );

    let cursor = 0;

    const replay = yield* census[release.source](
      (target) =>
        Effect.gen(function* () {
          const response = responses[cursor++];

          if (
            !response ||
            response.target !== target ||
            response.sentAt < sourceStartedAt ||
            response.receivedAt < response.sentAt ||
            response.finishedAt < response.receivedAt ||
            response.finishedAt > completedAt ||
            utcDay(response.finishedAt) !== sealed.day
          )
            return yield* fail(
              "Truck receipt does not match the next native census request and clocks.",
            );

          const bytes = yield* readBody(response.sha256, response.bytes);

          if (bytes.length !== response.bytes || hash(bytes) !== response.sha256)
            return yield* fail("Truck receipt body size or digest differs from the winning read.");

          return yield* decode(bytes);
        }),
      startedAt,
    );

    const { recordsProcessed, recordsRejected, recordsExcluded, duplicateVehicles } =
      replay.accounting;

    const membership = replay.vehicles
      .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
      .sort();

    if (
      cursor !== responses.length ||
      replay.vehicles.length !== expected.accepted ||
      recordsProcessed - recordsExcluded !== expected.processed ||
      recordsRejected !== expected.rejected ||
      duplicateVehicles !== expected.duplicates ||
      heavyTruckPartsHash(JSON.stringify([membership, [...replay.observedVins].sort()])) !==
        sealed.winningCheckpoint.snapshotSha256
    )
      return yield* fail(
        "Truck replay differs from the winning terminal census and donor accounting.",
      );

    return { ...replay, startedAt, ordinaryClock, pages: cursor };
  });
}
