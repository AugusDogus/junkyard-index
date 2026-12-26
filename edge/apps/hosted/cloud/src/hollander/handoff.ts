import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import { Schema } from "effect";
import { HOLLANDER_YARDS, usesHollanderPaging } from "@junkyard-index/crawlers/hollander-yards";
import {
  type HollanderBasicYard,
  isHollanderBasicYard,
} from "@junkyard-index/crawlers/hollander-placement";

const largeCardMiB: Record<HollanderBasicYard, number> = {
  aabcoautoparts: 24,
  autorecycling: 32,
  flap: 26,
  nwaupiautoparts: 32,
  pascoauto: 27,
  strickerauto: 50,
  vatchers: 24,
};

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const uuid = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));
const time = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
export const HollanderDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

const identity = {
  source: Schema.Literal("hollanderstores"),
  day: HollanderDay,
  runId: uuid,
  checkpointSha256: digest,
  nativeReceipt: digest,
};

export const HollanderWinner = Schema.Struct({ ...identity, manifestSha256: digest });

const phase = Schema.Literals(["opening", "closing"]);

const roster = Schema.Struct({
  phase,
  yard: Schema.NonEmptyString,
  attemptId: uuid,
  startedAt: time,
  receivedAt: time,
  finishedAt: time,
  url: Schema.String,
  method: Schema.Literal("POST"),
  form: Schema.Literal("hdnChangeDisplay=card"),
  status: Schema.Literal(200),
  mime: Schema.Literal("text/html"),
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 * 1024 * 1024 })),
});

const lookup = Schema.Struct({
  purpose: Schema.Literals(["missing", "native"]),
  membersSha256: digest,
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 * 1024 })),
});

const manifest = Schema.Struct({
  version: Schema.Literal(1),
  ...identity,
  startedAt: time,
  closedAt: time,
  ordinaryClock: Schema.optionalKey(Schema.Struct({ commitStartedAt: time, publishedAt: time })),
  rosters: Schema.Array(roster).check(
    Schema.isMinLength(HOLLANDER_YARDS.length * 2),
    Schema.isMaxLength(HOLLANDER_YARDS.length * 2),
  ),
  fieldsSha256: digest,
  makes: Schema.Array(lookup).check(Schema.isMaxLength(5000)),
});

export type HollanderHandoff = typeof manifest.Type;

export type HollanderWinner = typeof HollanderWinner.Type;

export type HollanderRosterReceipt = typeof roster.Type;

export function decodeHollanderHandoff(bytes: Uint8Array, winner: HollanderWinner, now: number) {
  if (bytes.length > 2 * 1024 * 1024 || digestBytes(bytes) !== winner.manifestSha256)
    throw new Error("Hollander manifest bytes differ from the winning archive digest.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

  const value = Schema.decodeUnknownSync(Schema.fromJsonString(manifest))(text, {
    onExcessProperty: "error",
  });

  const start = Date.parse(winner.day + "T07:00:00Z");

  if (
    !Number.isFinite(start) ||
    new Date(start).toISOString().slice(0, 10) !== winner.day ||
    value.day !== winner.day ||
    value.runId !== winner.runId ||
    value.checkpointSha256 !== winner.checkpointSha256 ||
    value.nativeReceipt !== winner.nativeReceipt ||
    value.startedAt < start ||
    new Date(value.startedAt).toISOString().slice(0, 10) !== winner.day ||
    value.closedAt < value.startedAt ||
    value.closedAt >= start + 86_400_000 ||
    value.closedAt > now ||
    value.closedAt - value.startedAt > 2 * 60 * 60 * 1000 ||
    (value.ordinaryClock !== undefined &&
      (value.ordinaryClock.commitStartedAt < value.closedAt ||
        value.ordinaryClock.publishedAt < value.ordinaryClock.commitStartedAt ||
        value.ordinaryClock.publishedAt > now))
  )
    throw new Error("Hollander winning run, UTC day or two-hour source window changed.");

  const attempts = new Set<string>();
  let previousFinish = value.startedAt;

  for (const [ordinal, receipt] of value.rosters.entries()) {
    const yard = HOLLANDER_YARDS[ordinal % HOLLANDER_YARDS.length];
    const expectedPhase = ordinal < HOLLANDER_YARDS.length ? "opening" : "closing";

    if (
      !yard ||
      usesHollanderPaging(yard) ||
      receipt.yard !== yard.code ||
      receipt.phase !== expectedPhase ||
      receipt.url !== yard.websiteUrl + "VehicleDealerSearch" ||
      receipt.bytes >
        (isHollanderBasicYard(yard.code) ? largeCardMiB[yard.code] : 16) * 1024 * 1024 ||
      attempts.has(receipt.attemptId) ||
      receipt.startedAt < previousFinish ||
      receipt.receivedAt < receipt.startedAt ||
      receipt.finishedAt < receipt.receivedAt ||
      receipt.finishedAt > value.closedAt
    )
      throw new Error("Hollander opening or closing request differs from the ordered winning run.");
    attempts.add(receipt.attemptId);
    previousFinish = receipt.finishedAt;
  }

  const keys = value.makes.map((batch) => batch.purpose + "/" + batch.membersSha256);

  if (new Set(keys).size !== keys.length)
    throw new Error("Hollander manifest repeats an ordered make lookup.");

  return value;
}
