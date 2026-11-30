import { strict as assert } from "node:assert";
import { join } from "node:path";
import {
  type TulsaDocumentReceipt,
  type TulsaTranscript,
} from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { publishTulsa } from "../src/tulsa/publish.ts";
import { sealTulsaDay } from "../src/tulsa/receipts.ts";

export const verifyTulsaPairedInventory = (
  archive: string,
  run: typeof TulsaTranscript.Type,
  keys: readonly string[],
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const load = (r: TulsaDocumentReceipt) =>
      Effect.promise(async () => {
        const key = keys[r.ordinal];
        assert.ok(key);

        return Bun.file(
          join(archive, "research", "ks_ok_nm_tx", "evidence", key + ".body"),
        ).bytes();
      });

    const publish = () =>
      publishTulsa(run, load, (r) => sealTulsaDay(r.day, r.workerStart, r.ordinaryRun, r.receipts));

    yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
    yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('chasencars','tulsa','Chase N Cars','Tulsa','OK',0)`;
    assert.ok(yield* Effect.isFailure(publish()));
    assert.deepEqual(
      yield* sql`SELECT sealed FROM crawl_budget.tulsa_day WHERE day=${run.day}::date`,
      [{ sealed: false }],
    );
    yield* sql`INSERT INTO inventory.accepted_census_baseline VALUES('chasencars','tulsa','test-ordinary','test-source',${run.workerStart - 1},661,repeat('a',64))`;
    const committed = yield* Effect.all([publish(), publish()], { concurrency: 2 });
    assert.deepEqual(committed[0], committed[1]);
    assert.deepEqual(
      yield* sql`SELECT (SELECT count(*)::int FROM inventory.crawl_publication) AS days,
    (SELECT count(*)::int FROM crawl_budget.tulsa_slot WHERE sha256 IS NOT NULL) AS controls,
    (SELECT count(*)::int FROM inventory.vehicle WHERE source='chasencars' AND location_code='tulsa') AS vehicles,
    (SELECT count(*)::int FROM search.vehicle WHERE source='chasencars' AND location_code='tulsa') AS cards,
    (SELECT sum(vehicles)::int FROM search.facet_count WHERE source='chasencars' AND location_code='tulsa') AS facets`,
      [{ days: 1, controls: 6, vehicles: 661, cards: 661, facets: 661 }],
    );
    yield* Effect.logInfo("Tulsa charged receipts and inventory committed atomically", {
      documents: 6,
      vehicles: 661,
      cards: 661,
      liveDays: 0,
    });
  });
