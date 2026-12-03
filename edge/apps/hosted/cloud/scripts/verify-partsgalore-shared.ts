import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { admit } from "../src/crawl-budget/authority.ts";
import { partsGalore, partsGaloreHost } from "../src/partsgalore/day.ts";
import { ordinaryPartsGalore } from "../src/partsgalore/ordinary.ts";
import { partsGalorePublication } from "../src/partsgalore/publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";

const day = new Date().toISOString().slice(0, 10);
const run = { day, runId: randomUUID() };
const attemptId = randomUUID();
const yardCode = partsGalore.yard.code;
const host = "host:" + partsGaloreHost;
const yard = "yard:partsgalore:" + yardCode;
const predecessor = "synthetic-predecessor";
const priorDigest = "1".repeat(64);
const priorTime = Date.now() - 86_400_000;
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");

const fixture = await Bun.file(
  new URL("../../../../../src/server/ingestion/fixtures/partsgalore-catalog.html", import.meta.url),
).text();

const newVins = Array.from({ length: 1048 }, (_, i) => "2C4RC1CG6ER" + String(i).padStart(6, "0"));
const vins = ["3N69R9M338069", "2C4RC1CG6ER328677", ...newVins].sort();

const html = fixture.replace(
  "</tbody>",
  newVins
    .map(
      (vin) =>
        `<tr><td>2014</td><td>Chrysler</td><td>Town &amp; Country</td><td>${vin}</td><td></td><td>${day}</td><td>39</td></tr>`,
    )
    .join("") + "</tbody>",
);

const objects = new Map<string, Uint8Array>();

const archive = {
  createIfAbsent: (key: string, bytes: Uint8Array) =>
    Effect.sync(() => {
      if (!objects.has(key)) objects.set(key, Uint8Array.from(bytes));
    }),
  readIfSize: (key: string, size: number) =>
    Effect.sync(() => {
      const bytes = objects.get(key);

      return bytes?.length === size ? Uint8Array.from(bytes) : null;
    }),
};

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES (${host},1,0,1100,30000),(${yard},1,0,1100,30000)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES('partsgalore',${yardCode},${host},${yard})`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES('partsgalore',${host},NULL)`;
  yield* sql`INSERT INTO crawl_budget.native_route VALUES('partsgalore',${host},'GET',
    ${sha256(partsGalore.url)},${sha256("")},ARRAY[${yardCode}])`;

  let calls = 0;
  let status = 200;
  let failed = false;
  let body = html;

  const send = async (input: string, init: RequestInit) => {
    assert.equal(input, partsGalore.url);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("user-agent"), "JunkyardIndex/1.0");
    assert.equal(new Headers(init?.headers).get("accept"), "text/html");
    assert(init?.signal);
    calls++;

    if (failed) throw Error("Synthetic timeout");
    const headers = new Headers({ "content-type": "text/html" });

    if (status === 429) headers.set("retry-after", "240");
    const response = new Response(body, { status, headers });
    Object.defineProperty(response, "url", { value: partsGalore.url });

    return response;
  };

  const demand = (runId = run.runId) =>
    ordinaryPartsGalore({ day, runId }, archive, send).pipe(Effect.map(HttpServerResponse.toWeb));

  assert.equal((yield* demand()).status, 409);
  assert.equal(calls, 0);
  yield* seedSourceCensusBaseline({
    source: "partsgalore",
    runId: predecessor,
    publishedAt: priorTime,
    accepted: vins.length,
    sha256: priorDigest,
    yards: [{ code: yardCode, accepted: vins.length }],
  });
  yield* sql`INSERT INTO crawl_budget.partsgalore_day VALUES(${day}::date,${run.runId}::uuid,${attemptId}::uuid,
    ${predecessor},${priorDigest},${priorTime},${vins.length},repeat('c',64),now() - interval '1 hour')`;
  assert.equal((yield* demand(randomUUID())).status, 409);

  const competitor = {
    id: randomUUID(),
    source: "partsgalore",
    destination: {
      kind: "group" as const,
      url: new URL(partsGalore.url),
      method: "GET" as const,
      localYards: [yardCode],
    },
    native: {
      runId: run.runId,
      logicalKeySha256: sha256("competing"),
      requestBodySha256: sha256(""),
    },
  };

  assert.equal((yield* admit("vercel", competitor)).decision, "defer");
  assert.equal((yield* admit("cloudflare", competitor, undefined, day)).decision, "defer");
  assert.equal(calls, 0);

  const firstPair = yield* Effect.all([demand(), demand()], { concurrency: "unbounded" });
  assert(firstPair.some((r) => r.status === 200));
  assert.equal(calls, 1);

  const retained = yield* demand();
  assert.equal(retained.headers.get("x-partsgalore-sha256"), sha256(html));
  assert.equal(yield* Effect.promise(() => retained.text()), html);
  assert.equal(calls, 1);

  // Simulate a lost completion between immutable archive acceptance and permit finish.
  yield* sql`UPDATE crawl_budget.attempt SET finished_at=NULL,outcome=NULL WHERE id=${attemptId}::uuid`;
  yield* sql`UPDATE crawl_budget.scope SET pending_group=${attemptId}::uuid WHERE id=${yard}`;
  const recovered = yield* demand();
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("x-partsgalore-sha256"), sha256(html));
  assert.equal(calls, 1);

  // Native publication consumes the physical receipt directly, with its own predecessor.
  const { manifest, parts } = yield* partsGalorePublication(run, archive);

  const identity = {
    source: manifest.source,
    day,
    runId: manifest.runId,
    closureSha256: manifest.closureSha256,
  };

  yield* openSourceCensus(manifest);

  for (const part of parts) yield* stageSourceCensusPart(identity, part);
  const receipt = yield* publishSourceCensus(identity);
  assert.equal(receipt.accepted, vins.length);
  assert.deepEqual(yield* publishSourceCensus(identity), receipt);

  const membership = yield* sql<{
    vin: string;
    locationCode: string;
  }>`SELECT vin,location_code AS "locationCode" FROM search.vehicle
    WHERE source='partsgalore' ORDER BY vin`;

  assert.deepEqual(membership.map(({ vin }) => vin).sort(), vins);

  // Simulate a missing archive after a delivery. Neither consumer can buy a send.
  objects.clear();
  assert.equal((yield* demand()).status, 502);
  assert(yield* Effect.flip(partsGalorePublication(run, archive)));
  assert.equal(calls, 1);
  assert.equal(
    (yield* sql`SELECT vin FROM search.vehicle WHERE source='partsgalore'`).length,
    vins.length,
  );

  // Reset this disposable ledger to rehearse independent failure days.
  const reset = () =>
    sql`DELETE FROM crawl_budget.native_document`.pipe(
      Effect.andThen(sql`DELETE FROM crawl_budget.attempt_yard`),
      Effect.andThen(sql`DELETE FROM crawl_budget.native_attempt`),
      Effect.andThen(sql`DELETE FROM crawl_budget.attempt`),
      Effect.andThen(
        sql`UPDATE crawl_budget.scope SET usage_day=NULL,used=0,candidate_used=0,next_send_at='-infinity'`,
      ),
      Effect.andThen(sql`UPDATE crawl_budget.partsgalore_day SET previous_run_id=${receipt.runId},
      previous_digest=${receipt.closureSha256},previous_published_at=${receipt.committedAt},drained_at=now()+interval '1 second'`),
      Effect.andThen(Effect.sleep("1100 millis")),
    );

  yield* reset();
  status = 429;
  const blocked = yield* demand();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "240");
  assert.equal((yield* demand()).status, 429);
  assert.equal(calls, 2);
  assert.equal(
    (yield* sql`SELECT * FROM crawl_budget.scope WHERE next_send_at > now()+interval '230 seconds'`)
      .length,
    2,
  );

  yield* reset();
  failed = true;
  assert.equal((yield* demand()).status, 503);
  assert.equal((yield* demand()).status, 504);
  assert.equal(calls, 3);

  yield* reset();
  failed = false;
  status = 200;
  body = "<html>Incomplete inventory</html>";
  assert.equal((yield* demand()).status, 200);
  assert(yield* Effect.flip(partsGalorePublication(run, archive)));
  assert.equal(calls, 4);
  assert.equal(
    (yield* sql`SELECT vin FROM search.vehicle WHERE source='partsgalore'`).length,
    vins.length,
  );

  console.log(
    JSON.stringify({
      bodySha256: sha256(html),
      membershipSha256: sha256(
        JSON.stringify(
          membership.map(({ vin, locationCode }) => JSON.stringify([vin, locationCode])).sort(),
        ),
      ),
      published: receipt.accepted,
      successDayRequests: 1,
      failureScenarios: 3,
      supplierNetwork: 0,
    }),
  );
});

const socket = await Effect.runPromise(Config.String("TEST_PG_SOCKET"));

assert.match(socket, /^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/);

const url = Redacted.make(
  "postgresql://" + process.env.USER + "@localhost/postgres?host=" + encodeURIComponent(socket),
);

await Effect.runPromise(
  verify.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 4, prepare: false }))),
);
