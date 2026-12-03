import assert from "node:assert/strict";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import {
  InvalidMultiYardCensus,
  MultiYardManifest,
  MultiYardRelease,
  multiYardManifestKey,
} from "@junkyard-index/crawlers/multi-yard-ordinary";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  openSourceCensus,
  previousSourceYardCounts,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";
import {
  multiYardPublicationIdentity,
  prepareMultiYardPublication,
} from "../src/single-catalog/multi-yard.ts";

const folder = process.argv[2];

if (!folder) throw Error("Pass a private multi-yard fixture directory.");

const release = Schema.decodeUnknownSync(Schema.fromJsonString(MultiYardRelease))(
  await Bun.file(join(folder, "release.json")).text(),
);

const raw = await Bun.file(join(folder, multiYardManifestKey(release))).bytes();

const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(MultiYardManifest))(
  new TextDecoder().decode(raw),
);

const yards = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        code: Schema.NonEmptyString,
        accepted: Schema.Natural,
      }),
    ),
  ),
)(await Bun.file(join(folder, "prior-yards.json")).text());

const disposable = process.env.TEST_PG_SOCKET;

if (!disposable || !/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/.test(disposable))
  throw Error("Use a disposable Postgres socket for the publication proof.");

const url = await Effect.runPromise(Config.Redacted("PG_MIGRATION_URL"));

await Effect.runPromise(
  Effect.gen(function* () {
    const {
      manifest: plan,
      parts,
      evidence,
    } = yield* prepareMultiYardPublication(
      manifest.predecessor.accepted,
      release,
      raw,
      (key, size) =>
        Effect.tryPromise({
          try: async () => {
            const body = Bun.file(join(folder, key));

            if (body.size !== size) throw Error("Fixture bytes differ from the sealed batch.");

            return body.bytes();
          },
          catch: () =>
            new InvalidMultiYardCensus({
              message: "Missing or changed sealed multi-yard fixture.",
            }),
        }),
    );

    const sql = yield* SqlClient.SqlClient;
    const id = multiYardPublicationIdentity(release);
    const { predecessor } = manifest;
    yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
    yield* seedSourceCensusBaseline({
      source: release.source,
      runId: predecessor.sourceRunId,
      publishedAt: predecessor.publishedAt,
      accepted: predecessor.accepted,
      sha256: release.manifestSha256,
      yards,
    });
    assert.deepEqual(
      (yield* previousSourceYardCounts(release.source)).map(({ code, accepted }) => ({
        code,
        accepted,
      })),
      yards.toSorted((a, b) => a.code.localeCompare(b.code)),
    );

    yield* openSourceCensus(plan);

    for (const part of parts.toReversed()) yield* stageSourceCensusPart(id, part);

    const receipt = yield* publishSourceCensus(id);
    assert.deepEqual(yield* publishSourceCensus(id), receipt);

    const projected = yield* sql<{ vin: string; locationCode: string }>`
      SELECT vin,location_code AS "locationCode" FROM search.vehicle WHERE source=${release.source} ORDER BY vin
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
        source: receipt.source,
        accepted: receipt.accepted,
        projected: projected.length,
        yards: receipt.yards,
        evidence,
        supplierRequests: 0,
      }),
    );
  }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
);
