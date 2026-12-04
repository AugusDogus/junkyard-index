import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import type { PullapartYardArtifact } from "../src/pullapart/publication-manifest.ts";
import { pullapartYardIds } from "../src/pullapart/workflow-roster.ts";
import { dayId, type PullapartRun, workflowError } from "../src/pullapart/workflow-run.ts";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export const fixtureRun = (day: string) =>
  ({
    mode: "archive",
    day,
    runId: dayId({ mode: "archive", day }),
    startedAt: Date.parse(day + "T01:00:00Z"),
    rosterDigest: sha(JSON.stringify(pullapartYardIds)),
  }) satisfies PullapartRun;

export function vehicle(locationId: number, index: number) {
  const code = String(locationId);

  return {
    source: "pullapart",
    vin: code + "-" + String(index).padStart(5, "0"),
    year: 2004,
    make: "Ford",
    model: "Focus",
    stockNumber: String(index),
    color: "Red",
    engine: "2.0L",
    trim: "SE",
    transmission: "Automatic",
    imageUrl: null,
    availableDate: "2026-11-29T00:00:00Z",
    locationCode: code,
    locationName: "Pull-A-Part " + code,
    locationCity: "Akron",
    state: "Ohio",
    stateAbbr: "OH",
    lat: 41,
    lng: -81,
    detailsUrl: "https://example.invalid/inventory",
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: "A",
    space: null,
  } satisfies PullapartYardArtifact["closure"]["vehicles"][number];
}

function yardFixture(run: PullapartRun, id: number): PullapartYardArtifact {
  const total =
    new Map([
      [3, 1001],
      [43, 0],
    ]).get(id) ?? 150;

  const vehicles = Array.from({ length: total }, (_, i) => vehicle(id, i));

  if (id === 4 && vehicles[0])
    vehicles[0] = { ...vehicles[0], vin: vehicle(3, 0).vin, stockNumber: "cross-yard" };

  if (id === 3 && vehicles[1]) vehicles.push({ ...vehicles[1], stockNumber: "cross-make" });

  return {
    yard: {
      source: "pullapart",
      code: String(id),
      name: "Fixture " + id,
      operator: "Pull-A-Part",
      address: "1 Main",
      city: "Akron",
      state: "OH",
      postalCode: "44301",
      websiteUrl: null,
      phone: "",
      email: null,
      lat: null,
      lng: null,
    },
    closure: { runId: run.runId, locationId: id, makeIds: total ? [1, 2] : [], vehicles },
  };
}

export const publicationFixtures = (run: PullapartRun) => {
  const artifacts = new Map(pullapartYardIds.map((id) => [id, yardFixture(run, id)]));

  const manifest = [...artifacts].map(([locationId, v]) => ({
    runId: run.runId,
    rosterDigest: run.rosterDigest,
    locationId,
    digest: sha(JSON.stringify(v)),
    vehicles: v.closure.vehicles.length,
  }));

  const load = (entry: { locationId: number; digest: string }) => {
    const artifact = artifacts.get(entry.locationId);

    if (!artifact || sha(JSON.stringify(artifact)) !== entry.digest)
      return Effect.fail(workflowError("Test yard digest mismatch."));

    return Effect.succeed(artifact);
  };

  return { artifacts, manifest, load };
};

export function baselineFixture(run: PullapartRun) {
  const runId = "legacy-test";
  const prefix = "ingestion-runs/" + runId + "/pullapart/";
  const path = prefix + "chunk.json-AbCd1234.gz";

  const blob = gzipSync(
    JSON.stringify({
      vehicles: [vehicle(3, 0), { ...vehicle(4, 0), vin: vehicle(3, 0).vin }, vehicle(43, 0)],
      observedVins: [],
    }),
  );

  const proof = {
    source: "pullapart",
    runId,
    sourceRunId: runId + ":pullapart",
    status: "success",
    acceptanceStatus: "accepted",
    publishedAt: run.startedAt - 86_400_000,
    uniqueVehicles: 2,
    snapshotChunks: [
      prefix + "checkpoint-state/state.json.gz",
      path,
      prefix + "checkpoint-state/state.json-XyZ123.gz",
    ],
    chunks: [{ path, sha256: sha(blob) }],
    yardChecks: pullapartYardIds.map((id) => ({
      source: "pullapart",
      locationCode: String(id),
      outcome: "fetched",
      reportedRunId: runId,
      lastCheckedRunId: runId,
    })),
  };

  const bytes = (input: typeof proof) => new TextEncoder().encode(JSON.stringify(input));

  return { proof, blob, bytes, sha };
}
