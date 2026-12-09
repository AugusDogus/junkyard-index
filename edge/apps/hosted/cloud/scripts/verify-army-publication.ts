import { verifyCatalogOwnerClocks } from "./catalog-owner-clocks.ts";
import { keepsArmyVin } from "../src/bristol/owners.ts";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  readCatalogPredecessor,
  seedCatalogPredecessor,
  verifyCatalogPredecessor,
} from "./catalog-predecessor.ts";
import { Vehicle } from "@junkyard-index/inventory";
import { VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { PgClient } from "@effect/sql-pg";
import {
  armyTestPage,
  armyTestRecord,
  armyTestRow,
} from "@junkyard-index/crawlers/army-test-support";
import { Config, Effect, Redacted, Schema, Struct } from "effect";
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
import { verifyScheduledArmyAcquisition } from "./verify-scheduled-army-acquisition.ts";

const rosterFields = [
  "vin",
  "source",
  "location_code",
  "stock_number",
  "year",
  "make",
  "model",
  "source_make",
  "source_model",
  "color",
  "available_date",
  "details_url",
  "parts_url",
] as const;

const rosterRow = Schema.Struct(Struct.pick(Vehicle.fields, rosterFields));

const decodeCache = Schema.Array(
  Schema.Struct({ pattern: Schema.NonEmptyString, data: Schema.NullOr(VinDecode) }),
);

const ledger = Schema.Struct({
  accepted: Schema.Natural,
  processed: Schema.Natural,
  duplicates: Schema.Natural,
  rejected: Schema.Natural,
});

async function readReplay() {
  const args = process.argv.slice(2);

  if (args.length) {
    const [body, roster, run, cache] = args;

    if ((args.length !== 4 && args.length !== 5) || !body || !roster || !run || !cache)
      throw Error(
        "Supply the retained catalog, accepted roster, run ledger and candidate VIN decode records.",
      );

    return {
      html: await Bun.file(body).text(),
      decodes: Schema.decodeUnknownSync(decodeCache)(await Bun.file(cache).json()),
      roster: Schema.decodeUnknownSync(Schema.Array(rosterRow))(await Bun.file(roster).json()),
      counts: Schema.decodeUnknownSync(ledger)(await Bun.file(run).json()),
    };
  }

  const roster = Array.from({ length: 100 }, (_, i) => ({
    vin: "1GCCS19635A" + String(i).padStart(6, "0"),
    stock_number: String(1001 + i),
    year: 2005,
    location_code: "lima",
    source: "army" as const,
    make: "Chevrolet",
    model: "S-10",
    source_make: "Chevrolet",
    source_model: "S-10 Pickup",
    color: "Blue",
    available_date: null,
    details_url: singleCatalogSources.army.url,
    parts_url: null,
  }));

  const html = armyTestPage(
    roster
      .map((row, i) =>
        armyTestRow({
          ...armyTestRecord,
          vin: row.vin,
          make: row.source_make,
          model: row.source_model,
          stock: row.stock_number,
          id: String(i + 1),
        }),
      )
      .join(""),
  );

  return {
    html,
    decodes: [
      {
        pattern: "v2:1GCCS1965A:2005",
        data: { year: 2005, make: "Chevrolet", model: "S-10 Pickup", trim: null },
      },
    ],
    roster,
    counts: { accepted: roster.length, processed: roster.length, rejected: 0, duplicates: 0 },
  };
}

const { html, roster, counts, decodes } = await readReplay();
const predecessorPath = process.argv[6];

const predecessorFixture = predecessorPath
  ? await readCatalogPredecessor(predecessorPath)
  : undefined;

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = Date.now();
  assert.equal(yield* Effect.isFailure(nextArmyDay(now)), true);
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,${decodes.length})`;
  yield* sql`INSERT INTO inventory.vin_decode_cache(pattern,data,updated_at)
    SELECT pattern,data,0 FROM jsonb_to_recordset(${JSON.stringify(decodes)}::jsonb) AS d(pattern text,data jsonb)`;
  yield* seedSourceCensusBaseline({
    source: "army",
    runId: "test-predecessor",
    accepted: counts.accepted,
    publishedAt: now - 86_400_000,
    sha256: "1".repeat(64),
    yards: [{ code: "lima", accepted: counts.accepted }],
  });

  const { archive, winner, objects, marker } = yield* Effect.scoped(
    verifyScheduledArmyAcquisition(html),
  );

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
    ${JSON.stringify({ accepted: counts.accepted, committedAt: evidence.finishedAt })}::jsonb)`;
  assert.deepEqual(yield* nextArmyDay(now), winner);
  assert.equal(yield* Effect.isFailure(publishArmyDay(winner, archive)), true);
  yield* sql`DELETE FROM inventory.source_census WHERE source='army' AND run_id='delayed'`;

  const prior = yield* seedCatalogPredecessor(parts, now - 86_400_000, predecessorFixture);
  // An older Worker already staged these exact archive parts before listing clocks were split.
  const oldPlan = Struct.omit(manifest, ["explicitlyObservedVins"]);

  const modern = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const result = yield* publishArmyDay(winner, archive);
        assert.equal(result.receipt.accepted, counts.accepted);
        yield* verifyCatalogPredecessor(parts, result.receipt.committedAt);

        return yield* Effect.fail("reset modern fixture" as const);
      }),
    )
    .pipe(Effect.flip);

  assert.equal(modern, "reset modern fixture");

  const altered = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* openSourceCensus({
          ...oldPlan,
          expected: { ...oldPlan.expected, rejected: oldPlan.expected.rejected + 1 },
        });
        assert.equal(yield* Effect.isFailure(publishArmyDay(winner, archive)), true);

        return yield* Effect.fail("reset conflicting fixture" as const);
      }),
    )
    .pipe(Effect.flip);

  assert.equal(altered, "reset conflicting fixture");
  yield* openSourceCensus(oldPlan);

  for (const part of parts) yield* stageSourceCensusPart(id, part);

  const storedPlan = () =>
    sql`SELECT plan FROM inventory.source_census WHERE source='army' AND run_id=${id.runId}`;

  const original = yield* storedPlan();
  const published = yield* publishArmyDay(winner, archive);
  assert.deepEqual(yield* storedPlan(), original);
  assert.equal(published.receipt.accepted, counts.accepted);
  assert.equal(yield* nextArmyDay(Date.now()), null);
  assert.deepEqual(yield* publishArmyDay(winner, archive), published);

  yield* verifyCatalogPredecessor(parts, published.receipt.committedAt);

  const actual = yield* Schema.decodeUnknownEffect(Schema.Array(rosterRow))(
    yield* sql`SELECT vin,source,location_code,stock_number,year,make,model,source_make,source_model,color,available_date,details_url,parts_url FROM inventory.vehicle WHERE source='army' AND missing_since_at IS NULL`,
  );

  const expected = new Map(roster.map((row) => [row.vin, row]));
  assert.equal(expected.size, roster.length);
  assert.equal(actual.length, expected.size);

  const mismatches = actual.filter((row) => !isDeepStrictEqual(row, expected.get(row.vin))).length;

  assert.equal(mismatches, 0);
  const firstPart = parts[0];
  assert(firstPart);
  yield* verifyCatalogOwnerClocks(firstPart, keepsArmyVin);
  console.log(
    JSON.stringify({
      ...counts,
      compared: actual.length,
      predecessorRows: prior.total,
      fields: rosterFields.length,
      decodePatterns: decodes.length,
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
