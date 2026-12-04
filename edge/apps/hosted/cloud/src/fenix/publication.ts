import { replayFenixTerminal } from "@junkyard-index/crawlers/fenix-terminal";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { conflict } from "../publication/source-policy.ts";
import { publishVerifiedCensus } from "../publication/verified.ts";

const epoch = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const manifest = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Literal("fenix"),
    day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
    runId: Schema.String.check(Schema.isUUID(4)),
    startedAt: epoch,
    completedAt: epoch,
    ordinaryClock: Schema.Struct({ commitStartedAt: epoch, publishedAt: epoch }),
    terminalSha256: digest,
    accepted: Schema.Natural,
    processed: Schema.Natural,
    rejected: Schema.Natural,
    duplicates: Schema.Natural,
  }),
);

export const publishFenixTerminal = Effect.fnUntraced(function* (
  manifestBytes: Uint8Array,
  closureSha256: string,
  terminal: Uint8Array,
) {
  if (
    manifestBytes.length > 16_384 ||
    createHash("sha256").update(manifestBytes).digest("hex") !== closureSha256
  )
    return yield* conflict(
      "The Fenix publication manifest differs from the approved ledger receipt.",
    );

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
    catch: () => conflict("Invalid Fenix manifest encoding."),
  });

  const run = yield* Schema.decodeUnknownEffect(manifest)(text, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() =>
      conflict("Invalid Fenix publication manifest. Recover the accepted ledger receipt."),
    ),
  );

  const { source, day, runId, startedAt, completedAt, ordinaryClock } = run;

  if (
    new Date(startedAt).toISOString().slice(0, 10) !== day ||
    completedAt < startedAt ||
    ordinaryClock.commitStartedAt < completedAt ||
    ordinaryClock.publishedAt < ordinaryClock.commitStartedAt
  )
    return yield* conflict(
      "Fenix run and publication timestamps disagree with the selected UTC day or ordinary event order.",
    );
  const census = yield* replayFenixTerminal(terminal, run.terminalSha256, startedAt, completedAt);
  const processed = census.vehicles.length + census.rejected + census.duplicates;

  if (
    census.vehicles.length !== run.accepted ||
    processed !== run.processed ||
    census.rejected !== run.rejected ||
    census.duplicates !== run.duplicates
  )
    return yield* conflict("Fenix terminal accounting differs from the accepted ordinary ledger.");

  return yield* publishVerifiedCensus(
    {
      source,
      day,
      runId,
      startedAt,
      closureSha256,
      yards: census.yards,
      vehicles: census.vehicles,
      accounting: {
        recordsProcessed: census.raw,
        recordsExcluded: census.raw - processed,
        recordsRejected: census.rejected,
        duplicateVehicles: census.duplicates,
      },
    },
    ordinaryClock,
    census.presence,
  );
});
