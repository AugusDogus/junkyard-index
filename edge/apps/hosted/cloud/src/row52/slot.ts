import { Effect, Schema } from "effect";
import { validAttempt, type NativeAttempt } from "../native-archive/contract.ts";
import { archivePolicy } from "../native-archive/policy.ts";
import { emptyRequestSha256, refuse, Row52Checkpoint, row52LogicalKey, sha256 } from "./closure.ts";

const fields = Row52Checkpoint.fields;

const slot = Schema.Struct({
  day: fields.day,
  runId: fields.runId,
  ordinal: fields.ordinal,
  before: fields.before,
  index: Schema.Natural.check(Schema.isLessThan(64)),
  url: Schema.NonEmptyString.check(Schema.isMaxLength(8192)),
  localYards: Schema.Array(Schema.String).check(Schema.isMaxLength(19)),
});

export type Row52Slot = typeof slot.Type;

export function row52Attempt(input: Row52Slot) {
  return Effect.gen(function* () {
    const s = yield* Schema.decodeUnknownEffect(slot)(input);
    // An ordinal and position consume one physical send even if a retry sees another URL,
    // directory, cursor or run. Recovery additionally verifies the full request identity.
    const id = sha256(JSON.stringify(["row52-slot/v1", s.day, s.ordinal, s.index]));
    const url = URL.parse(s.url);

    if (!url || url.href !== s.url) return yield* refuse("Invalid Row52 slot URL.");

    const a: NativeAttempt = {
      day: s.day,
      runId: s.runId,
      stack: "cloudflare",
      source: "row52",
      method: "GET",
      url: s.url,
      localYards: s.localYards,
      requestBodySha256: emptyRequestSha256,
      attemptId:
        id.slice(0, 8) +
        "-" +
        id.slice(8, 12) +
        "-4" +
        id.slice(13, 16) +
        "-8" +
        id.slice(17, 20) +
        "-" +
        id.slice(20, 32),
      logicalKeySha256: row52LogicalKey(s.runId, s.before, s.index, s.url),
    };

    if (!validAttempt(a) || !archivePolicy(a))
      return yield* refuse("The Row52 slot does not identify an allowed physical request.");

    return a;
  });
}
