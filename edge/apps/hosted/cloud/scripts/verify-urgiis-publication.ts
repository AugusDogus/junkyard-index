import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PgClient } from "@effect/sql-pg";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { censusPartDigest, seedSourceCensusBaseline } from "../src/publication/source.ts";
import { publishUrgiisArchive } from "../src/urgiis/publish.ts";

const legacy = Schema.fromJsonString(
  Schema.Struct({
    documentsSha256: Schema.NonEmptyString,
    vehicles: Schema.Array(Schema.Struct({ vin: Schema.String })),
    observedVins: Schema.Array(Schema.String),
    accounting: Schema.Struct({
      recordsProcessed: Schema.Natural,
      recordsExcluded: Schema.Natural,
      recordsRejected: Schema.Natural,
      duplicateVehicles: Schema.Natural,
    }),
  }),
);

const dir = process.argv[2];

if (!dir)
  throw new Error(
    "Pass the directory containing the nine pinned legacy URG replay receipts and raw JSONL files.",
  );

const path = (code: string) => join(dir, code + "-documents.jsonl");
const open = (code: string) => createReadStream(path(code));
const tenants: { code: string; bytes: number; sha256: string }[] = [];
const baseline: { code: string; accepted: number }[] = [];
const owners = new Map<string, string>();
const observed = new Set<string>();
const goldenHash = createHash("sha256");
const protectedOnly = new Map<string, string>();
const expected = { raw: 0, processed: 0, unique: 0, rejected: 0, reportedDuplicates: 0 };

for (const t of Object.values(URGIIS_TENANTS)) {
  const bytes = await readFile(join(dir, t.code + "-expected.json"));
  goldenHash.update(bytes);
  const r = Schema.decodeUnknownSync(legacy)(bytes.toString("utf8"));
  tenants.push({ code: t.code, bytes: (await stat(path(t.code))).size, sha256: r.documentsSha256 });
  baseline.push({ code: t.yard.code, accepted: r.vehicles.length });

  if (t.code === "eagle" || t.code === "higgins") continue;

  for (const { vin } of r.vehicles) {
    if (!owners.has(vin)) owners.set(vin, t.yard.code);
    observed.add(vin);
  }

  for (const vin of r.observedVins) {
    observed.add(vin);
    protectedOnly.set(vin, t.yard.code);
  }

  expected.raw += r.accounting.recordsProcessed;
  expected.processed += r.accounting.recordsProcessed - r.accounting.recordsExcluded;
  expected.rejected += r.accounting.recordsRejected;
  expected.reportedDuplicates += r.accounting.duplicateVehicles;
}

assert.equal(
  goldenHash.digest("hex"),
  "b7c34933db6fb07b618941be2ac1ccce1d81351ac96a0e07cab23457ff559705",
  "Rebuild the nine source receipts with the pinned legacy collector.",
);

expected.unique = owners.size;

const start = Date.parse("2026-11-17T12:00:00Z");

const manifest = {
  source: "urgiis",
  day: "2026-11-17",
  runId: "mixed-archive-rehearsal",
  startedAt: start,
  tenants,
};

const digest = censusPartDigest(manifest);
const publish = () => publishUrgiisArchive(JSON.stringify(manifest), digest, open);

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  yield* seedSourceCensusBaseline({
    source: "urgiis",
    runId: "rehearsal-prior",
    publishedAt: start - 86_400_000,
    accepted: baseline.reduce((n, y) => n + y.accepted, 0),
    sha256: "a".repeat(64),
    yards: baseline,
  });
  const held = "eagle-martinsburg";
  const claimed = owners.keys().next().value;
  const protectedRow = [...protectedOnly].find(([vin]) => !owners.has(vin));
  assert(claimed && protectedRow);
  const [protectedVin, protectedYard] = protectedRow;

  for (const [source, code, vin] of [
    ["urgiis", held, "held-rehearsal-vin"],
    ["vinplus", "higher", claimed],
    ["urgiis", protectedYard, protectedVin],
  ] as const) {
    yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES(${source},${code},'old','city','CA',1)`;
    yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
      VALUES(${vin},${source},2000,'Ford','Focus',${code},'old','California','CA',36,-119,1,1)`;
  }

  yield* sql`UPDATE inventory.vehicle SET missing_since_at=2,missing_run_count=1 WHERE vin=${protectedVin}`;

  const corrupt = {
    ...manifest,
    tenants: tenants.map((t) => (t.code === "eagle" ? { ...t, sha256: "0".repeat(64) } : t)),
  };

  assert(
    Result.isFailure(
      yield* Effect.result(
        publishUrgiisArchive(JSON.stringify(corrupt), censusPartDigest(corrupt), open),
      ),
    ),
  );
  assert.deepEqual(yield* sql`SELECT run_id FROM inventory.source_census`, []);
  const receipt = yield* publish();
  assert.equal(receipt.accepted, owners.size);
  assert.equal(receipt.observed, observed.size);
  assert.equal(receipt.yards, 7);
  assert.deepEqual(yield* publish(), receipt);
  assert.deepEqual(yield* sql`SELECT plan->'expected' AS counts FROM inventory.source_census`, [
    { counts: expected },
  ]);

  const actual = yield* sql<{
    vin: string;
    code: string;
  }>`SELECT vin,location_code AS code FROM inventory.vehicle WHERE source='urgiis'`;

  const wanted = new Map(owners);
  wanted.delete(claimed);
  wanted.set(protectedVin, protectedYard);
  wanted.set("held-rehearsal-vin", held);
  assert.deepEqual(new Map(actual.map((v) => [v.vin, v.code])), wanted);
  assert.deepEqual(yield* sql`SELECT source FROM inventory.vehicle WHERE vin=${claimed}`, [
    { source: "vinplus" },
  ]);
  assert.deepEqual(
    yield* sql`SELECT last_seen_at::float8 AS seen FROM inventory.vehicle WHERE vin='held-rehearsal-vin'`,
    [{ seen: 1 }],
  );
  assert.deepEqual(
    yield* sql`SELECT last_seen_at::float8 AS seen FROM inventory.vehicle WHERE vin=${protectedVin}`,
    [{ seen: receipt.committedAt }],
  );
  assert.deepEqual(
    yield* sql`SELECT code FROM inventory.source_census_published_yard WHERE disposition='preserved' ORDER BY code`,
    [{ code: held }, { code: "higgins" }],
  );

  const projections = yield* sql<{
    vin: string;
    code: string;
  }>`SELECT vin,location_code AS code FROM search.vehicle WHERE source='urgiis'`;

  wanted.delete("held-rehearsal-vin");
  assert.deepEqual(new Map(projections.map((v) => [v.vin, v.code])), wanted);
  yield* Effect.logInfo({ receipt, expected });
});

const socket = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
)(process.env.TEST_PG_SOCKET);

await Effect.runPromise(
  Effect.gen(function* () {
    const user = yield* Config.String("USER");
    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          url: Redacted.make(
            "postgresql://" + user + "@localhost/postgres?host=" + encodeURIComponent(socket),
          ),
          prepare: false,
          maxConnections: 1,
        }),
      ),
    );
  }),
);
