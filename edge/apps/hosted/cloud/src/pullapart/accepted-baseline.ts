import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { CensusVehicle } from "../publication/contracts.ts";
import { seedSourceCensusBaseline } from "../publication/source.ts";
import { pullapartYardIds } from "./workflow-roster.ts";
import { workflowError } from "./workflow-run.ts";

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const rawPath = Schema.String.check(
  Schema.isPattern(
    /^ingestion-runs\/[\w-]+\/pullapart\/(?:checkpoint-state\/)?[\w-]+\.json(?:-[A-Za-z0-9]+)?\.gz$/u,
  ),
);

const pointer = Schema.Struct({ path: rawPath, sha256: sha });

const fetched = Schema.Struct({
  locationCode: Schema.NonEmptyString,
  outcome: Schema.Literal("fetched"),
});

const receipt = Schema.Struct({
  source: Schema.Literal("pullapart"),
  runId: Schema.String.check(Schema.isPattern(/^[\w-]+$/u)),
  sourceRunId: Schema.NonEmptyString,
  status: Schema.Literal("success"),
  acceptanceStatus: Schema.Literal("accepted"),
  publishedAt: Schema.Natural,
  uniqueVehicles: Schema.Int.check(Schema.isGreaterThan(0)),
  snapshotChunks: Schema.NonEmptyArray(rawPath),
  chunks: Schema.NonEmptyArray(pointer),
  yardChecks: Schema.Array(
    Schema.Struct({
      ...fetched.fields,
      source: Schema.Literal("pullapart"),
      reportedRunId: Schema.NonEmptyString,
      lastCheckedRunId: Schema.NonEmptyString,
    }),
  ),
});

const chunk = Schema.Struct({
  vehicles: Schema.Array(CensusVehicle),
  observedVins: Schema.Array(Schema.NonEmptyString),
  yardChecks: Schema.optionalKey(Schema.Array(fetched)),
  restart: Schema.optionalKey(Schema.Literal(true)),
});

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

// snapshotChunks is the ordered SQLite source-run pointer list. The capture records
// a SHA for each inventory blob and the fetched yard_check rows from the same run.
export function seedPullapartAccepted<E, R>(
  bytes: Uint8Array,
  expectedSha: string,
  readChunk: (path: string) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    if (digest(bytes) !== expectedSha)
      return yield* workflowError(
        "Pull-A-Part bootstrap receipt checksum differs from the verified capture.",
      );

    const json = yield* Effect.try({
      try: () => text(bytes),
      catch: () => workflowError("Pull-A-Part bootstrap receipt has invalid UTF-8."),
    });

    const proof = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(receipt))(json, {
      onExcessProperty: "error",
    });

    const codes = pullapartYardIds.map(String);
    const checks = new Set(proof.yardChecks.map((y) => y.locationCode));
    const chunkPaths = proof.snapshotChunks.filter((path) => !path.includes("/checkpoint-state/"));

    if (
      proof.sourceRunId !== proof.runId + ":pullapart" ||
      proof.publishedAt <= 0 ||
      checks.size !== codes.length ||
      proof.yardChecks.length !== codes.length ||
      proof.yardChecks.some(
        (y) => y.reportedRunId !== proof.runId || y.lastCheckedRunId !== proof.runId,
      ) ||
      codes.some((code) => !checks.has(code)) ||
      new Set(proof.snapshotChunks).size !== proof.snapshotChunks.length ||
      proof.snapshotChunks.some(
        (path) => !path.startsWith("ingestion-runs/" + proof.runId + "/pullapart/"),
      ) ||
      chunkPaths.length !== proof.chunks.length ||
      proof.chunks.some((v, i) => v.path !== chunkPaths[i])
    )
      return yield* workflowError(
        "The bootstrap lacks the complete ordered source-run chunk list or its 35 fetched yard checks.",
      );

    const first = new Map<string, string>();

    for (const blob of proof.chunks) {
      const contents = yield* readChunk(blob.path);

      if (digest(contents) !== blob.sha256)
        return yield* workflowError(
          "The captured Pull-A-Part chunk checksum differs for " + blob.path,
        );

      const body = yield* Effect.try({
        try: () => text(gunzipSync(contents, { maxOutputLength: 64 * 1024 * 1024 })),
        catch: () =>
          workflowError("The captured Pull-A-Part chunk cannot be decoded: " + blob.path),
      });

      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(chunk))(body);

      if (page.restart) first.clear();

      for (const vehicle of page.vehicles) {
        if (
          vehicle.source !== "pullapart" ||
          !checks.has(vehicle.locationCode) ||
          !vehicle.vin.trim()
        )
          return yield* workflowError(
            "A Pull-A-Part bootstrap donor falls outside the accepted source or fetched yard roster.",
          );

        if (!first.has(vehicle.vin)) first.set(vehicle.vin, vehicle.locationCode);
      }
    }

    if (first.size !== proof.uniqueVehicles)
      return yield* workflowError(
        "Pull-A-Part bootstrap VIN count differs from the accepted production publication.",
      );
    const counts = new Map(codes.map((code) => [code, 0]));

    for (const code of first.values()) counts.set(code, (counts.get(code) ?? 0) + 1);

    return yield* seedSourceCensusBaseline({
      source: "pullapart",
      runId: proof.sourceRunId,
      publishedAt: proof.publishedAt,
      accepted: first.size,
      sha256: expectedSha,
      yards: codes.map((code) => ({ code, accepted: counts.get(code) ?? 0 })),
    });
  });
}
