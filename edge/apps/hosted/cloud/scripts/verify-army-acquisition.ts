import { strict as assert } from "node:assert";
import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { type NativeArchive, sha256 } from "../src/native-archive/body.ts";
import {
  ordinaryArmyDocument,
  recoverArmyDocument,
} from "../src/single-catalog/army-acquisition.ts";

export const armyAcquisitionFixture = Effect.fnUntraced(function* (html: string) {
  const sql = yield* SqlClient.SqlClient;
  const { url, yard } = singleCatalogSources.army;
  const day = new Date().toISOString().slice(0, 10);
  const demand = { day, runId: crypto.randomUUID() };
  const sibling = { day, runId: crypto.randomUUID() };
  const objects = new Map<string, Uint8Array>();

  const archive: NativeArchive<never> = {
    readIfSize: (key, size) =>
      Effect.sync(() => {
        const stored = objects.get(key);

        return stored?.byteLength === size ? stored : null;
      }),
    createIfAbsent: (key, bytes) =>
      Effect.sync(() => {
        if (!objects.has(key)) objects.set(key, bytes.slice());
      }),
  };

  let sends = 0;

  const send = async (target: string, init: RequestInit) => {
    assert.equal(target, url);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    sends++;
    const response = new Response(html, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: target });

    return response;
  };

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES('host:armysauto.com',2,0,1600,60000),('yard:army:lima',1,0,1600,60000)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES('army','lima','host:armysauto.com','yard:army:lima')`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES('army','host:armysauto.com',NULL)`;
  yield* sql`INSERT INTO crawl_budget.native_route VALUES('army','host:armysauto.com','GET',${sha256(url)},${sha256("")},ARRAY['lima'])`;

  const marker = `ownership/army/v1/${day}/${yard.code}`;

  const owner = Buffer.from(
    JSON.stringify({ day, source: "army", yard: yard.code, stack: "cloudflare" }),
  );

  return { day, archive, send, sends: () => sends, objects, marker, owner, demand, sibling };
});

export const verifyArmyAcquisition = Effect.fnUntraced(function* (html: string) {
  const sql = yield* SqlClient.SqlClient;

  const { day, archive, send, sends, objects, marker, owner, demand, sibling } =
    yield* armyAcquisitionFixture(html);

  assert.equal((yield* ordinaryArmyDocument(demand, archive, send)).status, 409);
  objects.set(marker, owner);
  assert.equal((yield* ordinaryArmyDocument(demand, archive, send)).status, 409);
  assert.equal(sends(), 0);

  yield* sql`UPDATE crawl_budget.scope SET daily_limit=1 WHERE id='host:armysauto.com'`;

  const pair = yield* Effect.all(
    [ordinaryArmyDocument(demand, archive, send), ordinaryArmyDocument(sibling, archive, send)],
    { concurrency: 2 },
  );

  assert.deepEqual(pair.map((r) => r.status).sort(), [200, 409]);

  const [winner, loser] = pair[0].status === 200 ? [demand, sibling] : [sibling, demand];
  assert.equal((yield* ordinaryArmyDocument(winner, archive, send)).status, 409);
  assert.equal((yield* recoverArmyDocument(loser, archive)).status, 409);
  const recovered = yield* recoverArmyDocument(winner, archive);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers["x-army-sha256"], sha256(html));
  assert.equal(recovered.headers["x-army-run"], winner.runId);
  const dispatch = `archive/army/${day}/${winner.runId}/dispatch`;
  const clock = objects.get(dispatch);
  assert.ok(clock);
  objects.delete(dispatch);
  assert.equal((yield* recoverArmyDocument(winner, archive)).status, 409);
  objects.set(dispatch, clock);
  assert.equal(sends(), 1);
  assert.deepEqual(
    yield* sql`SELECT used,candidate_used FROM crawl_budget.scope
    WHERE id IN ('host:armysauto.com','yard:army:lima')`,
    [
      { used: 1, candidate_used: 1 },
      { used: 1, candidate_used: 1 },
    ],
  );
  yield* Effect.logInfo(
    "Army admitted one of two concurrent runs. Recovery used the original run and did not dispatch again.",
  );

  return { archive, winner, objects, marker };
});
