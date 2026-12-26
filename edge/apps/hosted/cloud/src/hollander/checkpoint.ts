import { Schema } from "effect";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { type HollanderWinner } from "./handoff.ts";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";

// The scope is the pinned legacy connector's fingerprint of its yard registry
// and the "card-or-paged-list/blank-make-vpic/check-digit/bounded-census-v3" parser.
const terminal = Schema.Struct({
  source: Schema.Literal("hollanderstores"),
  version: Schema.Literal(2),
  scope: Schema.Literal("f9f17bfc"),
  phase: Schema.Literal("complete"),
  nativeReceipt: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  requests: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })),
  checksum: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/)),
  statePath: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  preserved: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HOLLANDER_YARDS.length),
    ),
  ),
});

export function winningTerminal(bytes: Uint8Array, winner: HollanderWinner) {
  if (!bytes.length || bytes.length > 2048 || digestBytes(bytes) !== winner.checkpointSha256)
    throw new Error(
      "Hollander stored terminal cursor differs from the independently promoted head.",
    );

  const result = Schema.decodeUnknownSync(Schema.fromJsonString(terminal))(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    { onExcessProperty: "error" },
  );

  const path = result.statePath.split("/");
  const preserved = result.preserved ?? [];
  const registry = new Set<string>(HOLLANDER_YARDS.map((yard) => yard.code));

  if (
    result.nativeReceipt !== winner.nativeReceipt ||
    path.length !== 5 ||
    path[0] !== "ingestion-runs" ||
    path[1] !== winner.runId ||
    path[2] !== winner.source ||
    path[3] !== "checkpoint-state" ||
    !/^state(?:-[a-zA-Z0-9]+)?\.json(?:-[a-zA-Z0-9]+)?\.gz$/.test(path[4] ?? "") ||
    new Set(preserved).size !== preserved.length ||
    preserved.some((yard) => !registry.has(yard))
  )
    throw new Error(
      "Hollander terminal cursor references a foreign run, state path or preserved yard.",
    );

  return { requests: result.requests, preserved };
}
