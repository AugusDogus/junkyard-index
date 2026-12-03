import assert from "node:assert/strict";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import {
  DirectModelManifest,
  DirectModelRelease,
  InvalidModelCensus,
  modelManifestKey,
} from "@junkyard-index/crawlers/model-census-ordinary";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  modelPublicationIdentity,
  prepareModelPublication,
} from "../src/model-census/publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";

const folder = process.argv[2];

if (!folder) throw Error("Pass a private model census fixture directory.");

const release = Schema.decodeUnknownSync(Schema.fromJsonString(DirectModelRelease))(
  await Bun.file(join(folder, "release.json")).text(),
);

const raw = await Bun.file(join(folder, modelManifestKey(release))).bytes();

const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(DirectModelManifest))(
  new TextDecoder().decode(raw),
);

const read = (key: string, expected: number) =>
  Effect.tryPromise({
    try: async () => {
      const file = Bun.file(join(folder, key));

      if (file.size !== expected)
        throw Error("Model census fixture has a missing or changed document.");

      return file.bytes();
    },
    catch: () =>
      new InvalidModelCensus({ message: "Model-census proof lacks a bounded original response." }),
  });

const disposable = process.env.TEST_PG_SOCKET;

if (!disposable || !/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/.test(disposable))
  throw Error("Run this verifier with its disposable Postgres socket.");

const url = await Effect.runPromise(Config.Redacted("PG_MIGRATION_URL"));

await Effect.runPromise(
  Effect.gen(function* () {
    const {
      manifest: plan,
      parts,
      evidence,
    } = yield* prepareModelPublication(manifest.predecessor.accepted, release, raw, read);

    const sql = yield* SqlClient.SqlClient;
    const id = modelPublicationIdentity(release);
    const [yard] = plan.yards;
    const { predecessor } = manifest;
    yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
    yield* seedSourceCensusBaseline({
      source: release.source,
      runId: predecessor.sourceRunId,
      publishedAt: predecessor.publishedAt,
      accepted: predecessor.accepted,
      sha256: release.manifestSha256,
      yards: [{ code: yard.code, accepted: predecessor.accepted }],
    });
    yield* openSourceCensus(plan);

    for (const part of parts.toReversed()) yield* stageSourceCensusPart(id, part);
    const receipt = yield* publishSourceCensus(id);
    assert.deepEqual(yield* publishSourceCensus(id), receipt);

    const projected = yield* sql<{ vin: string; locationCode: string }>`
    SELECT vin,location_code AS "locationCode"
    FROM search.vehicle WHERE source=${release.source} ORDER BY vin
  `;

    assert.deepEqual(
      projected,
      parts
        .flatMap(({ vehicles }) => vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })))
        .sort((a, b) => a.vin.localeCompare(b.vin)),
    );
    assert.equal(projected.length, manifest.accepted);
    console.log(
      JSON.stringify({
        accepted: receipt.accepted,
        projected: projected.length,
        source: receipt.source,
        evidence,
        supplierRequests: 0,
      }),
    );
  }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
);
