import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import {
  armyTestPage,
  armyTestRecord,
  armyTestRow,
} from "@junkyard-index/crawlers/army-test-support";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Config, Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";
import { prepareSingleCatalogPublication } from "../src/single-catalog/publication.ts";

const day = "2026-12-01";
const startedAt = Date.parse(day + "T15:00:00Z");
const predecessorPublishedAt = startedAt - 86_400_000;
const legacyRunId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const protectedArmyVin = "1HGCM82633A005554";
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const partsFixture = await Bun.file(
  new URL("../../../../../src/server/ingestion/fixtures/partsgalore-catalog.html", import.meta.url),
).text();

const partsVins = [
  "3N69R9M338069",
  "2C4RC1CG6ER328677",
  ...Array.from({ length: 1048 }, (_, i) => "2C4RC1CG6ER" + String(i).padStart(6, "0")),
];

const partsBody = partsFixture.replace(
  "</tbody>",
  partsVins
    .slice(2)
    .map(
      (vin) =>
        `<tr><td>2014</td><td>Chrysler</td><td>Town &amp; Country</td><td>${vin}</td><td></td><td>2026-11-30</td><td>39</td></tr>`,
    )
    .join("") + "</tbody>",
);

const armyVins = Array.from({ length: 207 }, (_, i) => "1HGCM82633A" + String(i).padStart(6, "0"));

const armyRows = armyVins.map((vin, i) =>
  armyTestRow({ ...armyTestRecord, vin, id: String(i + 1), stock: String(i + 1001) }),
);

armyRows.push(
  armyTestRow({
    ...armyTestRecord,
    id: "901",
    vin: protectedArmyVin,
    stock: "2001",
    model: "Unknown",
  }),
  armyTestRow({ ...armyTestRecord, id: "902", vin: "INVALID-1", stock: "2002" }),
  armyTestRow({ ...armyTestRecord, id: "903", vin: "INVALID-2", stock: "2003" }),
);

function prepare(
  source: keyof typeof singleCatalogSources,
  html: string,
  vins: readonly string[],
  observed: readonly string[],
  rejected: number,
) {
  const { url, yard } = singleCatalogSources[source];
  const body = Buffer.from(html);
  const scope = { source, legacyRunId, day };

  const manifest = Buffer.from(
    JSON.stringify({
      ...scope,
      sourceRunId: "10000000-0000-4000-8000-000000000003",
      startedAt,
      completedAt: startedAt + 3000,
      ordinaryClock: { commitStartedAt: startedAt + 3100, publishedAt: startedAt + 4000 },
      predecessor: {
        runId: "10000000-0000-4000-8000-000000000004",
        sourceRunId: "10000000-0000-4000-8000-000000000005",
        publishedAt: predecessorPublishedAt,
        accepted: vins.length,
      },
      document: {
        url,
        status: 200,
        sentAt: startedAt + 1000,
        receivedAt: startedAt + 1500,
        finishedAt: startedAt + 2000,
        sha256: sha(body),
        bytes: body.length,
      },
      accepted: vins.length,
      processed: vins.length + rejected,
      rejected,
      duplicates: 0,
      snapshotSha256: sha(
        JSON.stringify([vins.map((vin) => JSON.stringify([vin, yard.code])).sort(), observed]),
      ),
    }),
  );

  return prepareSingleCatalogPublication(
    vins.length,
    { ...scope, candidateRunId: runId, manifestSha256: sha(manifest) },
    manifest,
    () => Effect.succeed(body),
  );
}

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
      VALUES ('army','lima','Army','Lima','OH',1)`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,location_name,location_city,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
    VALUES (${protectedArmyVin},'army','lima',2003,'Honda','Accord','Army','Lima','Ohio','OH',40,-84,1,1)`;

  const candidates = [
    yield* prepare("partsgalore", partsBody, partsVins, [], 0),
    yield* prepare("army", armyTestPage(armyRows.join("")), armyVins, [protectedArmyVin], 3),
  ];

  for (const candidate of candidates) {
    const { manifest, parts } = candidate;
    const { source, day, runId, closureSha256, priorAccepted } = manifest;
    const [yard] = manifest.yards;

    yield* seedSourceCensusBaseline({
      source,
      runId: "synthetic-predecessor",
      publishedAt: predecessorPublishedAt,
      accepted: priorAccepted,
      sha256: "1".repeat(64),
      yards: [{ code: yard.code, accepted: priorAccepted }],
    });
    yield* openSourceCensus(manifest);
    const id = { source, day, runId, closureSha256 };

    for (const part of parts.toReversed()) yield* stageSourceCensusPart(id, part);

    const receipt = yield* publishSourceCensus(id);
    assert.deepEqual(yield* publishSourceCensus(id), receipt);
    assert.equal(receipt.accepted, priorAccepted);
    assert.equal(receipt.observed, priorAccepted + (source === "army" ? 1 : 0));
    assert.equal(receipt.yards, 1);
  }

  const rows = yield* sql<{
    source: string;
    vin: string;
    actual: string | null;
    firstSeen: number;
  }>`
    select i.source,i.vin,s.source as actual,i.first_seen_at::float8 as "firstSeen"
    from inventory.vehicle i left join search.vehicle s using (vin)`;

  assert.deepEqual(
    rows
      .filter(({ source }) => source === "partsgalore")
      .map(({ vin }) => vin)
      .sort(),
    [...partsVins].sort(),
  );
  assert.deepEqual(
    rows
      .filter(({ source }) => source === "army")
      .map(({ vin }) => vin)
      .sort(),
    [...armyVins, protectedArmyVin].sort(),
  );
  assert(
    rows
      .filter(({ vin }) => vin !== protectedArmyVin)
      .every(
        ({ source, actual, firstSeen }) => source === actual && firstSeen === startedAt + 3100,
      ),
  );
  assert.deepEqual(
    yield* sql`select missing_since_at from inventory.vehicle where vin=${protectedArmyVin}`,
    [{ missing_since_at: null }],
  );
  console.log(
    JSON.stringify({
      accepted: { partsgalore: partsVins.length, army: armyVins.length },
      projected: rows.length - 1,
      retainedPresence: 1,
      providerRequests: 0,
    }),
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const path = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    const user = yield* Config.String("USER");

    const url = Redacted.make(
      "postgresql://" + user + "@localhost/postgres?host=" + encodeURIComponent(path),
    );

    yield* verify.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);
