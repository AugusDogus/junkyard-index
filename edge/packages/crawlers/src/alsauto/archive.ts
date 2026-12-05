import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { AlsautoRejected, readAlsautoCensus } from "./census.ts";
import {
  ALSAUTO_API,
  ALSAUTO_CATALOG,
  ALSAUTO_MAX_PAGES,
  ALSAUTO_MAX_REQUESTS,
  ALSAUTO_MAX_BODY_BYTES,
  ALSAUTO_MINIMUM_INVENTORY,
  ALSAUTO_YARD,
} from "./yard.ts";

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const prior = Schema.NullOr(Schema.Natural);

export const AlsautoReplay = Schema.Struct({
  archiveDigest: digest,
  previousAcceptedCount: prior,
  startedAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
});

const archive = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Literal("alsauto"),
    version: Schema.Literal(1),
    scope: digest,
    phase: Schema.Literal("complete"),
    previousAcceptedCount: prior,
    evidence: Schema.Array(
      Schema.NonEmptyString.check(Schema.isMaxLength(ALSAUTO_MAX_BODY_BYTES)),
    ).check(Schema.isMaxLength(ALSAUTO_MAX_REQUESTS)),
    checksum: digest,
  }),
);

function scope(revision: string) {
  return hash(
    JSON.stringify([
      ALSAUTO_API,
      ALSAUTO_CATALOG,
      ALSAUTO_YARD,
      ALSAUTO_MINIMUM_INVENTORY,
      ALSAUTO_MAX_PAGES,
      revision,
    ]),
  );
}

const scopes = new Map([
  [scope("complete-ajax-census-and-replay-v1"), "owner"],
  [scope("complete-ajax-census-and-replay-v2"), "ajax"],
] as const);

export const replayAlsautoArchive = Effect.fnUntraced(function* (
  input: typeof AlsautoReplay.Type,
  raw: string,
) {
  const expected = yield* Schema.decodeUnknownEffect(AlsautoReplay)(input, {
    onExcessProperty: "error",
  });

  if (Buffer.byteLength(raw) > 16 * 1024 * 1024 || hash(raw) !== expected.archiveDigest)
    return yield* new AlsautoRejected({
      message: "Franklin terminal archive exceeds 16 MiB or differs from its immutable address",
    });

  const { checksum, ...cursor } = yield* Schema.decodeUnknownEffect(archive)(raw, {
    onExcessProperty: "error",
  });

  const authority = scopes.get(cursor.scope);

  if (
    !authority ||
    cursor.previousAcceptedCount !== expected.previousAcceptedCount ||
    hash(JSON.stringify(cursor)) !== checksum
  )
    return yield* new AlsautoRejected({
      message: "Franklin archive scope, predecessor or checkpoint checksum differs",
    });
  let ordinal = 0;

  const census = yield* readAlsautoCensus(
    () => {
      const body = cursor.evidence[ordinal++];

      return body === undefined
        ? Effect.fail(
            new AlsautoRejected({ message: "Franklin archive ended before the closing control" }),
          )
        : Effect.succeed(body);
    },
    cursor.previousAcceptedCount,
    new Date(expected.startedAt),
    authority,
  );

  if (ordinal !== cursor.evidence.length)
    return yield* new AlsautoRejected({
      message: "Franklin archive contains responses after the closing owner",
    });

  return { ...census, controls: ordinal };
});

export { ALSAUTO_MINIMUM_INVENTORY, ALSAUTO_YARD } from "./yard.ts";
