import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Effect, Schema } from "effect";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { type NativeAttempt, uuid, validAttempt } from "../native-archive/contract.ts";
import { NativeArchiveUnavailable, readNativeAttempt } from "../native-archive/reader.ts";

const { url, yard } = singleCatalogSources.army;
const source = "army";
const stack = "cloudflare";

export const ArmyAcquisitionDemand = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  runId: uuid,
});

export type ArmyAcquisitionDemand = typeof ArmyAcquisitionDemand.Type;

export function armyAttemptId(day: string) {
  // All run IDs for one UTC date share the same permanent admission ID.
  // Only the winning run can recover the associated immutable response.
  const id = sha256("army/v1/" + day);

  return `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
}

export function armyAttempt({ day, runId }: ArmyAcquisitionDemand): NativeAttempt {
  return {
    attemptId: armyAttemptId(day),
    stack,
    source,
    day,
    runId,
    logicalKeySha256: sha256(JSON.stringify([source, day, runId, url])),
    method: "GET",
    url,
    localYards: [yard.code],
    requestBodySha256: sha256(""),
  };
}

export function ownsArmyDay<E>(
  day: string,
  archive: Pick<NativeArchive<E>, "readIfSize">,
  trigger: "ordinary" | "cron" = "ordinary",
) {
  const owner = { day, source, yard: yard.code, stack };
  const expected = Buffer.from(JSON.stringify(trigger === "cron" ? { ...owner, trigger } : owner));

  return archive
    .readIfSize(`ownership/army/v1/${day}/${yard.code}`, expected.length)
    .pipe(Effect.map((stored) => stored !== null && expected.equals(stored)));
}

export const armyClockPath = (a: NativeAttempt) => `archive/army/${a.day}/${a.runId}/dispatch`;

// Fixed-width decimal fields make an exact bounded read possible with the shared archive.
const clockBytes = 50;

export const readArmyClock = (body: Uint8Array | null, day: string) => {
  const raw = body && new TextDecoder().decode(body);

  if (!raw || !/^\d{16}\n\d{16}\n\d{16}$/.test(raw)) return null;
  const [sentAt, receivedAt, finishedAt] = raw.split("\n").map(Number);

  if (
    sentAt === undefined ||
    receivedAt === undefined ||
    finishedAt === undefined ||
    !Number.isSafeInteger(sentAt) ||
    !Number.isSafeInteger(receivedAt) ||
    !Number.isSafeInteger(finishedAt) ||
    sentAt < Date.parse(day + "T00:00:00Z") ||
    finishedAt >= Date.parse(day + "T00:00:00Z") + 86_400_000 ||
    sentAt > receivedAt ||
    receivedAt > finishedAt
  )
    return null;

  return { sentAt, receivedAt, finishedAt };
};

export function readArmyDocument<E>(
  demand: ArmyAcquisitionDemand,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const a = armyAttempt(demand);

    if (
      !validAttempt(a) ||
      !(
        (yield* ownsArmyDay(a.day, archive)) ||
        (a.runId === a.attemptId && (yield* ownsArmyDay(a.day, archive, "cron")))
      )
    )
      return yield* new NativeArchiveUnavailable({
        message: "Army has no matching owner for this UTC day.",
      });
    const record = yield* readNativeAttempt(a, archive);
    const clocks = readArmyClock(yield* archive.readIfSize(armyClockPath(a), clockBytes), a.day);

    if (record.kind !== "document" || !clocks)
      return yield* new NativeArchiveUnavailable({
        message: "Army lacks the original completed document or its dispatch times.",
      });

    return { record, clocks };
  });
}
