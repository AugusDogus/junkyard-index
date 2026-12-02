import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import {
  WrenchApartArchiveError,
  WrenchApartBodies,
} from "@junkyard-index/crawlers/wrenchapart-census";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { censusPartDigest, seedSourceCensusBaseline } from "../src/publication/source.ts";
import { projectSearchRows, publishFacetCounts } from "../src/search/publish.ts";
import { publishWrenchApartArchive } from "../src/wrenchapart/publish.ts";

// The Nov 30 live yard counts set the scale. HTTP bodies and donor IDs are synthetic.
const roster = [
  { id: 2, accepted: 1754 },
  { id: 3, accepted: 2156 },
  { id: 4, accepted: 2317 },
  { id: 5, accepted: 1512 },
  { id: 8, accepted: 1113 },
  { id: 9, accepted: 1030 },
  { id: 10, accepted: 1448 },
];

const accepted = 11_330;
const origin = "https://api.wrenchapart.com";
const startedAt = Date.parse("2026-11-30T12:00:00Z");
const vin = (yard: number, i: number) => "WAP" + String(yard * 10_000 + i).padStart(14, "0");
const protectedVin = vin(2, 0);
const transferableVin = vin(2, 1);
const unchangedVin = "UNRELATED-CONTROL";
const bodies = new Map<string, Uint8Array>();

function receipt(url: string, data: Schema.Json) {
  const body = new TextEncoder().encode(JSON.stringify(data));
  const sha256 = createHash("sha256").update(body).digest("hex");
  bodies.set(sha256, body);

  return { url, status: 200, contentRange: null, link: null, bytes: body.length, sha256 };
}

function responses(yards: typeof roster) {
  const directory = receipt(
    origin + "/locations",
    yards.map(({ id }) => ({
      id,
      name: "Synthetic " + id,
      city: "Austin",
      state: "TX",
      slug: "yard-" + id,
      geoLat: 30,
      geoLng: -97,
    })),
  );

  return yards.map(({ id, accepted: n }) => ({
    directory,
    catalog: receipt(
      origin + "/v1/vehicles?locationId=" + id,
      Array.from({ length: n }, (_, i) => ({
        yard: id,
        vin: vin(id, i),
        modelYear: 2000,
        make: { name: "Ford" },
        model: { name: "FOCUS" },
        dateAdded: "2026-11-29T12:00:00Z",
      })),
    ),
  }));
}

function ordinary(yards: typeof roster) {
  const members = yards.flatMap(({ id, accepted: n }) =>
    Array.from({ length: n }, (_, i) => [vin(id, i), String(id)]),
  );

  const vinYardSha256 = censusPartDigest(
    members.sort(([a], [b]) => (a && b ? (a < b ? -1 : a > b ? 1 : 0) : 0)),
  );

  return {
    commitStartedAt: startedAt + 60_000,
    publishedAt: startedAt + 120_000,
    uniqueVehicles: members.length,
    vinYardSha256,
  };
}

const manifest = {
  source: "wrenchapart",
  day: "2026-11-30",
  runId: "wrenchapart-rehearsal",
  startedAt,
  responses: responses(roster),
  ordinary: ordinary(roster),
};

function publish(data: typeof manifest, unavailableOnRead: number | null = null) {
  let reads = 0;

  return publishWrenchApartArchive(JSON.stringify(data), censusPartDigest(data)).pipe(
    Effect.provideService(WrenchApartBodies, {
      read: ({ sha256 }) => {
        reads++;
        const body = bodies.get(sha256);

        return body && reads !== unavailableOnRead
          ? Effect.succeed(body)
          : Effect.fail(new WrenchApartArchiveError({ message: "Rehearsal body unavailable" }));
      },
    }),
  );
}

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  yield* seedSourceCensusBaseline({
    source: "wrenchapart",
    runId: "wrenchapart-preceding-rehearsal",
    publishedAt: startedAt - 86_400_000,
    accepted,
    sha256: "a".repeat(64),
    yards: roster.map(({ id, accepted }) => ({ code: String(id), accepted })),
  });

  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    VALUES ('pullnsave','control','Control','Austin','TX',1),
           ('upullitne','control','Retired','Austin','TX',1)`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,location_name,location_city,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
    SELECT vin,source,'control',2000,'Ford','Focus','Control','Austin','Texas','TX',30,-97,1,1
    FROM (VALUES (${protectedVin},'pullnsave'),(${transferableVin},'upullitne'),(${unchangedVin},'pullnsave')) v(vin,source)`;
  yield* projectSearchRows(sql`inventory.vehicle v`);
  yield* publishFacetCounts;

  const partialYards = roster.slice(0, -1);

  const partial = {
    ...manifest,
    runId: "partial-roster",
    responses: responses(partialYards),
    ordinary: ordinary(partialYards),
  };

  const refused = yield* Effect.result(publish(partial));
  assert(Result.isFailure(refused));
  assert.match(refused.failure.message, /existing source yard/);
  assert.deepEqual(yield* sql`SELECT yard FROM inventory.crawl_publication`, []);

  const unmatched = yield* Effect.result(
    publish({
      ...manifest,
      ordinary: { ...manifest.ordinary, vinYardSha256: "0".repeat(64) },
    }),
  );

  assert(Result.isFailure(unmatched));
  assert.match(unmatched.failure.message, /membership differs/);

  const retry = yield* Effect.result(publish(manifest, 28));
  assert(Result.isFailure(retry));
  assert.match(retry.failure.message, /Rehearsal body unavailable/);
  assert.deepEqual(
    yield* sql`SELECT count(*)::integer AS staged FROM inventory.source_census_part WHERE run_id=${manifest.runId}`,
    [{ staged: 14 }],
  );
  assert.deepEqual(yield* sql`SELECT yard FROM inventory.crawl_publication`, []);

  const before = performance.now();
  const published = yield* publish(manifest);
  const publicationMs = Math.round(performance.now() - before);

  assert.equal(published.accepted, accepted);
  assert.equal(published.observed, accepted);
  assert.equal(published.yards, roster.length);
  assert.deepEqual(yield* publish(manifest), published);
  assert.deepEqual(
    yield* sql`SELECT first_seen_at::float8 AS stamp FROM inventory.vehicle WHERE vin=${vin(2, 2)}`,
    [{ stamp: manifest.ordinary.commitStartedAt }],
  );
  assert.deepEqual(
    yield* sql`SELECT plan->'ordinaryClock' AS clock FROM inventory.source_census WHERE run_id=${manifest.runId}`,
    [
      {
        clock: {
          commitStartedAt: manifest.ordinary.commitStartedAt,
          publishedAt: manifest.ordinary.publishedAt,
        },
      },
    ],
  );

  assert.deepEqual(
    yield* sql`SELECT yard,accepted,observed FROM inventory.crawl_publication ORDER BY yard::integer`,
    roster.map(({ id, accepted }) => ({ yard: String(id), accepted, observed: accepted })),
  );

  const inventory = yield* sql<{
    vin: string;
    source: string;
    code: string;
    cardOwner: string | null;
    cardYard: string | null;
  }>`
    SELECT v.vin,v.source,v.location_code AS code,s.source AS "cardOwner",s.location_code AS "cardYard"
    FROM inventory.vehicle v LEFT JOIN search.vehicle s USING(vin)`;

  const expected = new Map<
    string,
    { vin: string; source: string; code: string; cardOwner: string; cardYard: string }
  >();

  for (const { id, accepted: n } of roster)
    for (let i = 0; i < n; i++) {
      const key = vin(id, i);
      const source = key === protectedVin ? "pullnsave" : "wrenchapart";
      const code = key === protectedVin ? "control" : String(id);
      expected.set(key, { vin: key, source, code, cardOwner: source, cardYard: code });
    }

  expected.set(unchangedVin, {
    vin: unchangedVin,
    source: "pullnsave",
    code: "control",
    cardOwner: "pullnsave",
    cardYard: "control",
  });
  assert.deepEqual(new Map(inventory.map((row) => [row.vin, row])), expected);
  assert.deepEqual(yield* sql`SELECT sum(vehicles)::integer AS total FROM search.facet_count`, [
    { total: expected.size },
  ]);
  assert.deepEqual(
    yield* sql`SELECT count(*)::integer AS staged FROM inventory.source_census_vehicle WHERE run_id=${manifest.runId}`,
    [{ staged: 0 }],
  );

  console.log(
    JSON.stringify({
      rawVehicles: accepted,
      yards: published.yards,
      storedVinAndCardMatches: expected.size,
      dispatches: 0,
      archiveResponses: manifest.responses.length * 2,
      publicationMs,
    }),
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    const user = yield* Config.String("USER");

    const url = Redacted.make(
      "postgresql://" + user + "@localhost/postgres?host=" + encodeURIComponent(socket),
    );

    yield* verify.pipe(Effect.provide(PgClient.layer({ url, prepare: false, maxConnections: 1 })));
  }),
);
