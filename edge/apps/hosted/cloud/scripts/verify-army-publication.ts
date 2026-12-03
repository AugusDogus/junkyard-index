import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import {
  armyTestPage,
  armyTestRecord,
  armyTestRow,
} from "@junkyard-index/crawlers/army-test-support";
import { Config, Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  openSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";
import {
  prepareArmyDay,
  nextArmyDay,
  publishArmyDay,
} from "../src/single-catalog/army-publication.ts";
import { sha256 } from "../src/native-archive/body.ts";
import { verifyArmyAcquisition } from "./verify-army-acquisition.ts";

const rosterRow = Schema.Struct({
  vin: Schema.String,
  location_code: Schema.String,
  stock_number: Schema.NullOr(Schema.String),
  year: Schema.Int,
});

const ledger = Schema.Struct({
  accepted: Schema.Natural,
  processed: Schema.Natural,
  duplicates: Schema.Natural,
  rejected: Schema.Natural,
});

async function readReplay() {
  const args = process.argv.slice(2);

  if (args.length) {
    const [body, roster, run] = args;

    if (args.length !== 3 || !body || !roster || !run)
      throw Error("Supply the retained catalog, accepted roster and run ledger together.");

    return {
      html: await Bun.file(body).text(),
      roster: Schema.decodeUnknownSync(Schema.Array(rosterRow))(await Bun.file(roster).json()),
      counts: Schema.decodeUnknownSync(ledger)(await Bun.file(run).json()),
    };
  }

  const roster = Array.from({ length: 100 }, (_, i) => ({
    vin: "1HGCM82633A" + String(i).padStart(6, "0"),
    stock_number: String(1001 + i),
    year: 2005,
    location_code: "lima",
  }));

  const html = armyTestPage(
    roster
      .map((row, i) =>
        armyTestRow({
          ...armyTestRecord,
          vin: row.vin,
          stock: row.stock_number,
          id: String(i + 1),
        }),
      )
      .join(""),
  );

  return {
    html,
    roster,
    counts: { accepted: roster.length, processed: roster.length, rejected: 0, duplicates: 0 },
  };
}

const { html, roster, counts } = await readReplay();

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { archive, winner, objects, marker } = yield* verifyArmyAcquisition(html);
  const now = Date.now();
  assert.equal(yield* Effect.isFailure(nextArmyDay(now)), true);
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  yield* seedSourceCensusBaseline({
    source: "army",
    runId: "test-predecessor",
    accepted: counts.accepted,
    publishedAt: now - 86_400_000,
    sha256: "1".repeat(64),
    yards: [{ code: "lima", accepted: counts.accepted }],
  });
  assert.deepEqual(yield* nextArmyDay(now), winner);
  assert.deepEqual(yield* nextArmyDay(now), winner);

  const owner = objects.get(marker);
  assert.ok(owner);
  objects.delete(marker);
  assert.equal(yield* Effect.isFailure(prepareArmyDay(winner, archive)), true);
  objects.set(marker, owner);
  assert.equal(
    yield* Effect.isFailure(prepareArmyDay({ ...winner, runId: crypto.randomUUID() }, archive)),
    true,
  );

  const prepared = yield* prepareArmyDay(winner, archive);
  const { id, manifest, parts, evidence } = prepared;
  assert.equal(evidence.bodySha256, sha256(html));
  assert.equal(evidence.bytes, Buffer.byteLength(html));
  assert.deepEqual(manifest.expected, {
    unique: counts.accepted,
    raw: counts.processed,
    processed: counts.processed,
    rejected: counts.rejected,
    reportedDuplicates: counts.duplicates,
  });
  const docKey = [...objects.keys()].find((k) => k.endsWith("/document/" + evidence.bodySha256));
  assert.ok(docKey);
  const body = objects.get(docKey);
  assert.ok(body);
  objects.set(docKey, new Uint8Array(body.length));
  assert.equal(yield* Effect.isFailure(prepareArmyDay(winner, archive)), true);
  objects.set(docKey, body);

  const invalid = Buffer.from("<html>Incomplete catalog</html>");
  const invalidHash = sha256(invalid);
  objects.set(docKey.replace(evidence.bodySha256, invalidHash), invalid);
  yield* sql`UPDATE crawl_budget.native_document SET sha256=${invalidHash}, bytes=${invalid.length}
    WHERE attempt_id=${id.runId}::uuid`;
  assert.equal(yield* Effect.isFailure(publishArmyDay(winner, archive)), true);
  yield* sql`UPDATE crawl_budget.native_document SET sha256=${evidence.bodySha256}, bytes=${body.length}
    WHERE attempt_id=${id.runId}::uuid`;

  // A prior source day committed after this dispatch. Keep this admission visible and fail closed.
  yield* sql`INSERT INTO inventory.source_census(source,day,run_id,closure_sha256,plan,receipt)
    VALUES('army',${winner.day}::date - 1,'delayed',repeat('a',64),'{}',
    ${JSON.stringify({ accepted: counts.accepted, committedAt: now })}::jsonb)`;
  assert.deepEqual(yield* nextArmyDay(now), winner);
  assert.equal(yield* Effect.isFailure(publishArmyDay(winner, archive)), true);
  yield* sql`DELETE FROM inventory.source_census WHERE source='army' AND run_id='delayed'`;

  yield* openSourceCensus(manifest);

  for (const part of parts) yield* stageSourceCensusPart(id, part);
  const published = yield* publishArmyDay(winner, archive);
  assert.equal(published.receipt.accepted, counts.accepted);
  assert.equal(yield* nextArmyDay(Date.now()), null);
  assert.deepEqual(yield* publishArmyDay(winner, archive), published);

  const actual = yield* Schema.decodeUnknownEffect(Schema.Array(rosterRow))(
    yield* sql`SELECT vin,location_code,year,stock_number FROM inventory.vehicle WHERE source='army' AND missing_since_at IS NULL`,
  );

  const expected = new Map(roster.map((row) => [row.vin, row]));
  assert.equal(expected.size, roster.length);
  assert.equal(actual.length, expected.size);

  const mismatches = actual.filter((row) => {
    const other = expected.get(row.vin);

    return (
      !other ||
      row.location_code !== other.location_code ||
      row.stock_number !== other.stock_number ||
      row.year !== other.year
    );
  }).length;

  assert.equal(mismatches, 0);
  console.log(
    JSON.stringify({
      ...counts,
      compared: actual.length,
      mismatches,
      sha256: evidence.bodySha256,
      bytes: evidence.bytes,
      supplierRequests: 0,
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
