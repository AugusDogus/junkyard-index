import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect, Schema } from "effect";
import { seedSourceCensusBaseline } from "../publication/source.ts";
import { pullapartYardIds } from "./workflow-roster.ts";
import { workflowError } from "./workflow-run.ts";

const proof = Schema.Struct({
  day: Schema.String,
  source: Schema.Literal("pullapart"),
  runId: Schema.NonEmptyString,
  sourceRunId: Schema.NonEmptyString,
  publishedAt: Schema.Natural,
  commitStartedAt: Schema.Natural,
  uniqueVehicles: Schema.Natural,
  yards: Schema.Array(Schema.Struct({ locationId: Schema.Int, acceptedCount: Schema.Natural })),
  proofSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const check = promisify(execFile);

const verifier = fileURLToPath(
  new URL("../../../../../packages/oracles/src/pullapart-projection-baseline.py", import.meta.url),
);

export const seedPullapartProjection = Effect.fnUntraced(function* (
  evidence: string,
  expectedSha: string,
) {
  const run = yield* Effect.tryPromise({
    try: () =>
      check("python3", [verifier, "prove", evidence], { encoding: "utf8", maxBuffer: 65536 }),
    catch: () =>
      workflowError(
        "The Pull-A-Part production projection verifier refused the stripped evidence. Check the retained raw capture and its custody hashes.",
      ),
  });

  if (createHash("sha256").update(run.stdout).digest("hex") !== expectedSha)
    return yield* workflowError(
      "The verified Pull-A-Part projection certificate differs from its expected SHA-256.",
    );

  const row = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(proof))(run.stdout, {
    onExcessProperty: "error",
  });

  if (
    row.yards.length !== pullapartYardIds.length ||
    row.yards.some((v, i) => v.locationId !== pullapartYardIds[i]) ||
    row.commitStartedAt > row.publishedAt ||
    !Number.isSafeInteger(row.publishedAt) ||
    row.yards.reduce((sum, y) => sum + y.acceptedCount, 0) !== row.uniqueVehicles
  )
    return yield* workflowError(
      "The verified projection certificate lacks the complete dated Pull-A-Part source and yard census.",
    );
  yield* seedSourceCensusBaseline({
    source: row.source,
    runId: row.sourceRunId,
    publishedAt: row.publishedAt,
    accepted: row.uniqueVehicles,
    sha256: expectedSha,
    yards: row.yards.map((y) => ({ code: String(y.locationId), accepted: y.acceptedCount })),
  });
});
