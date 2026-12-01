import { Effect, Schema } from "effect";
import { CensusPlan, type CensusIdentity } from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  previousSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import {
  fingerprint,
  type PullapartManifestEntry,
  type PullapartYardArtifact,
  verifiedManifest,
  yardParts,
} from "./publication-manifest.ts";
import { type PullapartRun, workflowError } from "./workflow-run.ts";

type OpenedYard = {
  entry: PullapartManifestEntry;
  ordinal: number;
  parts: readonly string[];
  makeRosterDigest: string;
};

type OpenedPullapart = {
  identity: CensusIdentity;
  startedAt: number;
  rosterDigest: string;
  yards: readonly OpenedYard[];
};

export function preparePullapartPublication<E, R>(
  run: PullapartRun,
  input: readonly PullapartManifestEntry[],
  loadYard: (entry: PullapartManifestEntry) => Effect.Effect<PullapartYardArtifact, E, R>,
) {
  return Effect.gen(function* () {
    const manifest = yield* verifiedManifest(run, input);

    const closureSha256 = fingerprint([
      run.runId,
      run.day,
      run.startedAt,
      run.rosterDigest,
      manifest.map((e) => [e.locationId, e.digest, e.vehicles]),
    ]);

    const identity = {
      source: "pullapart",
      day: run.day,
      runId: run.runId,
      closureSha256,
    } as const;

    const existing = yield* readSourceCensusPlan(identity);

    const priorAccepted =
      existing?.priorAccepted ?? (yield* previousSourceCensus("pullapart")).accepted;

    const unique = new Set<string>();
    const parts: string[] = [];
    const yards: OpenedYard[] = [];
    let processed = 0;

    for (const entry of manifest) {
      const artifact = yield* loadYard(entry);
      const ordinal = parts.length;
      const staged = yield* yardParts(entry, artifact, ordinal);
      const hashes = staged.map(censusPartDigest);
      parts.push(...hashes);
      yards.push({
        entry,
        ordinal,
        parts: hashes,
        makeRosterDigest: fingerprint(artifact.closure.makeIds),
      });

      for (const v of artifact.closure.vehicles) unique.add(v.vin);
      processed += entry.vehicles;
    }

    const plan = yield* Schema.decodeUnknownEffect(CensusPlan)({
      ...identity,
      startedAt: run.startedAt,
      priorAccepted,
      parts,
      yards: manifest.map((e) => ({ code: String(e.locationId), disposition: "accepted" })),
      expected: { raw: processed, processed, rejected: 0, unique: unique.size },
    });

    yield* openSourceCensus(plan);

    return {
      identity,
      startedAt: run.startedAt,
      rosterDigest: run.rosterDigest,
      yards,
    } satisfies OpenedPullapart;
  });
}

export const stagePullapartYard = Effect.fnUntraced(function* (
  opened: OpenedPullapart,
  yard: PullapartYardArtifact["yard"],
  closure: PullapartYardArtifact["closure"],
) {
  const sealed = opened.yards.find((y) => y.entry.locationId === closure.locationId);

  if (!sealed || sealed.makeRosterDigest !== fingerprint(closure.makeIds))
    return yield* workflowError(
      "The offered Pull-A-Part yard or make roster differs from its source closure.",
    );
  const parts = yield* yardParts(sealed.entry, { yard, closure }, sealed.ordinal);

  if (
    parts.length !== sealed.parts.length ||
    parts.some((p, i) => censusPartDigest(p) !== sealed.parts[i])
  )
    return yield* workflowError(
      "Pull-A-Part yard inventory differs from the immutable source closure.",
    );

  for (const part of parts) yield* stageSourceCensusPart(opened.identity, part);
});

export const publishPullapart = Effect.fnUntraced(function* (opened: OpenedPullapart) {
  const receipt = yield* publishSourceCensus(opened.identity);

  return {
    runId: receipt.runId,
    day: receipt.day,
    startedAt: opened.startedAt,
    rosterDigest: opened.rosterDigest,
    digest: receipt.closureSha256,
    committedAt: receipt.committedAt,
    accepted: receipt.accepted,
    observed: receipt.observed,
    yards: receipt.yards,
  };
});
