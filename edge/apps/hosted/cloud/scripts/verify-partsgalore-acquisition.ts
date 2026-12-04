import { verifyCatalogOwnerClocks } from "./catalog-owner-clocks.ts";
import { keepsPartsGaloreVin } from "../src/bristol/owners.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  readCatalogPredecessor,
  seedCatalogPredecessor,
  verifyCatalogPredecessor,
} from "./catalog-predecessor.ts";
import { seedYardDirectory } from "./published-yard-directory.ts";
import { PgClient } from "@effect/sql-pg";
import { Clock, Config, Effect, Redacted, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { admit } from "../src/crawl-budget/authority.ts";
import { partsGalore, partsGaloreHost } from "../src/partsgalore/day.ts";
import { acquirePartsGalore } from "../src/partsgalore/acquisition.ts";
import { recoverPartsGalore } from "../src/partsgalore/reader.ts";
import { decodeReport, type CrawlReport } from "@junkyard-index/crawl-evidence";
import { TestClock } from "effect/testing";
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

const example = fixture.replace(
  "</tbody>",
  newVins
    .map(
      (vin) =>
        `<tr><td>2014</td><td>Chrysler</td><td>Town &amp; Country</td><td>${vin}</td><td></td><td>${day}</td><td>39</td></tr>`,
    )
    .join("") + "</tbody>",
);

const [catalogPath, membershipPath, predecessorPath] = process.argv.slice(2);

assert.equal(Boolean(catalogPath), Boolean(membershipPath));

const html = catalogPath ? await Bun.file(catalogPath).text() : example;

const expectedVins = membershipPath
  ? Schema.decodeUnknownSync(Schema.Array(Schema.NonEmptyString))(
      await Bun.file(membershipPath).json(),
    )
  : vins;

const predecessorFixture = predecessorPath
  ? await readCatalogPredecessor(predecessorPath)
  : undefined;

const priorAccepted =
  predecessorFixture?.vehicles.filter((v) => v.missing_since_at === null).length ??
  expectedVins.length;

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
  let storeReport = true;
  const responseHeaders = new Headers();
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
    const headers = new Headers(responseHeaders);
    headers.set("content-type", "text/html");

    if (status === 429) headers.set("retry-after", "240");
    const response = new Response(body, { status, headers });
    Object.defineProperty(response, "url", { value: partsGalore.url });

    return response;
  };

  const clock = yield* TestClock.make();
  const opening = Date.parse(day + "T07:05:00Z");
  yield* clock.setTime(opening);
  const reports: (typeof CrawlReport.Type)[] = [];

  const acquire = (runId = run.runId) =>
    acquirePartsGalore(
      { day, runId },
      archive,
      (report, id) =>
        Effect.gen(function* () {
          assert.equal(id, attemptId);
          assert.equal(report.id, attemptId);
          reports.push(yield* decodeReport(report).pipe(Effect.orDie));

          return storeReport;
        }),
      send,
    ).pipe(Effect.provideService(Clock.Clock, clock));

  const demand = (runId = run.runId) =>
    recoverPartsGalore({ day, runId }, archive).pipe(Effect.map(HttpServerResponse.toWeb));

  assert(yield* Effect.isFailure(acquire()));

  assert.equal((yield* demand()).status, 409);
  assert.equal(calls, 0);
  yield* seedSourceCensusBaseline({
    source: "partsgalore",
    runId: predecessor,
    publishedAt: priorTime,
    accepted: priorAccepted,
    sha256: priorDigest,
    yards: [{ code: yardCode, accepted: priorAccepted }],
  });
  yield* sql`INSERT INTO crawl_budget.partsgalore_day VALUES(${day}::date,${run.runId}::uuid,${attemptId}::uuid,
    ${predecessor},${priorDigest},${priorTime},${priorAccepted},repeat('c',64),now() - interval '1 hour')`;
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

  assert(yield* Effect.isFailure(acquire()));
  yield* sql`INSERT INTO inventory.source_pause(singleton,captured_at,owner_paused,flag_paused)
    VALUES(true,${opening},'["partsgalore"]','[]')`;
  assert(yield* Effect.isFailure(acquire()));
  yield* sql`UPDATE inventory.source_pause SET owner_paused='[]'`;
  yield* clock.setTime(Date.parse(day + "T06:59:59Z"));
  assert(yield* Effect.isFailure(acquire()));
  yield* clock.setTime(opening);
  yield* sql`UPDATE crawl_budget.scope SET daily_limit=2 WHERE id=${host}`;
  assert(yield* Effect.isFailure(acquire()));
  yield* sql`UPDATE crawl_budget.scope SET daily_limit=1 WHERE id=${host}`;
  assert.equal((yield* demand()).status, 409);
  assert.equal(calls, 0);
  assert(yield* Effect.isFailure(acquire(randomUUID())));

  const pair = yield* Effect.all([Effect.isSuccess(acquire()), Effect.isSuccess(acquire())], {
    concurrency: 2,
  });

  assert(pair.includes(true));
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0]?.rows[0], {
    utcDay: Math.floor(Date.now() / 86400000),
    host: partsGaloreHost,
    yard: yardCode,
    transport: "http",
    outcome: { kind: "response", status: 200, challenge: false },
    count: 1,
  });
  assert.equal(calls, 1);

  const retained = yield* demand();
  assert.equal(retained.headers.get("x-partsgalore-sha256"), sha256(html));
  assert.equal(yield* Effect.promise(() => retained.text()), html);
  assert.equal(calls, 1);

  // Simulate a lost completion between immutable archive acceptance and permit finish.
  yield* sql`UPDATE crawl_budget.attempt SET finished_at=NULL,outcome=NULL WHERE id=${attemptId}::uuid`;
  yield* sql`UPDATE crawl_budget.scope SET pending_group=${attemptId}::uuid WHERE id=${yard}`;
  assert.equal((yield* demand()).status, 409);
  yield* acquire();
  const recovered = yield* demand();
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("x-partsgalore-sha256"), sha256(html));
  assert.equal(calls, 1);

  // Native publication consumes the physical receipt directly, with its own predecessor.
  const { manifest, parts, evidence } = yield* partsGalorePublication(run, archive);
  assert.deepEqual(evidence, {
    attemptId,
    originRunId: run.runId,
    bodySha256: sha256(html),
    bytes: Buffer.byteLength(html),
    admittedAt: recovered.headers.get("x-partsgalore-admitted-at"),
    finishedAt: recovered.headers.get("x-partsgalore-finished-at"),
  });

  const identity = {
    source: manifest.source,
    day,
    runId: manifest.runId,
    closureSha256: manifest.closureSha256,
  };

  const prior = yield* seedCatalogPredecessor(parts, priorTime, predecessorFixture);
  yield* openSourceCensus(manifest);

  for (const part of parts) yield* stageSourceCensusPart(identity, part);
  yield* seedYardDirectory(priorTime);
  // A late directory failure rolls back inventory, search, and the accepted receipt together.
  yield* sql`ALTER TABLE inventory.native_yard_context ADD CONSTRAINT fixture_detroit_hold
    CHECK (source <> 'partsgalore')`;
  assert(yield* Effect.isFailure(publishSourceCensus(identity)));
  assert.equal(
    (yield* sql`SELECT vin FROM search.vehicle WHERE source='partsgalore'`).length,
    prior.total,
  );
  assert.deepEqual(
    yield* sql`SELECT receipt FROM inventory.source_census WHERE source='partsgalore'`,
    [{ receipt: null }],
  );
  yield* sql`ALTER TABLE inventory.native_yard_context DROP CONSTRAINT fixture_detroit_hold`;
  const receipt = yield* publishSourceCensus(identity);
  assert.equal(receipt.accepted, expectedVins.length);
  assert.deepEqual(yield* publishSourceCensus(identity), receipt);
  yield* verifyCatalogPredecessor(parts, receipt.committedAt);

  const total =
    expectedVins.length +
    (yield* sql`SELECT vin FROM inventory.vehicle WHERE source='partsgalore' AND missing_since_at IS NOT NULL`)
      .length;

  assert.deepEqual(
    yield* sql`SELECT valid, (v->>'vehicles')::int AS vehicles
    FROM search.default_count_receipt, jsonb_array_elements(groups) v
    WHERE singleton AND v->>'source'='partsgalore'`,
    [{ valid: true, vehicles: total }],
  );
  assert.deepEqual(
    yield* sql`SELECT code, (context#>>'{yard,count}')::int AS vehicles
    FROM inventory.native_yard_context WHERE source='partsgalore'`,
    [{ code: yardCode, vehicles: expectedVins.length }],
  );
  assert.deepEqual(
    yield* sql`SELECT committed_at::float8 AS at FROM inventory.native_yard_directory`,
    [{ at: receipt.committedAt }],
  );

  const membership = yield* sql<{
    vin: string;
    locationCode: string;
  }>`SELECT vin,location_code AS "locationCode" FROM inventory.vehicle
    WHERE missing_since_at IS NULL AND source='partsgalore' ORDER BY vin`;

  assert.deepEqual(membership.map(({ vin }) => vin).sort(), expectedVins.toSorted());

  // Simulate a missing archive after a delivery. Neither consumer can buy a send.
  objects.clear();
  assert.equal((yield* demand()).status, 409);
  assert(yield* Effect.isFailure(acquire()));
  assert(yield* Effect.flip(partsGalorePublication(run, archive)));
  assert.equal(calls, 1);
  assert.equal(
    (yield* sql`SELECT vin FROM search.vehicle WHERE source='partsgalore'`).length,
    total,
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
      previous_digest=${receipt.closureSha256},previous_accepted=${receipt.accepted},previous_published_at=${receipt.committedAt},drained_at=now()+interval '1 second'`),
      Effect.andThen(Effect.sleep("1100 millis")),
    );

  yield* reset();
  status = 429;
  assert(yield* Effect.isFailure(acquire()));
  assert.equal((yield* demand()).status, 409);
  assert(yield* Effect.isFailure(acquire()));
  assert.equal(calls, 2);
  assert.equal(
    (yield* sql`SELECT * FROM crawl_budget.scope WHERE next_send_at > now()+interval '230 seconds'`)
      .length,
    2,
  );

  yield* reset();
  failed = true;
  assert(yield* Effect.isFailure(acquire()));
  assert(yield* Effect.isFailure(acquire()));
  assert.equal((yield* demand()).status, 409);
  assert.deepEqual(reports.at(-1)?.rows[0]?.outcome, { kind: "unanswered" });
  assert.equal(calls, 3);

  yield* reset();
  failed = false;
  status = 200;
  body = "<html>Incomplete inventory</html>";
  yield* acquire();
  assert.equal((yield* demand()).status, 200);
  assert(yield* Effect.flip(partsGalorePublication(run, archive)));
  assert.equal(calls, 4);
  assert.equal(
    (yield* sql`SELECT vin FROM search.vehicle WHERE source='partsgalore'`).length,
    total,
  );

  yield* reset();
  body = html;
  responseHeaders.set("link", '<https://example.invalid/other>; rel="next"');
  assert(yield* Effect.isFailure(acquire()));
  assert.equal((yield* demand()).status, 409);
  assert.equal(calls, 5);

  yield* reset();
  responseHeaders.delete("link");
  storeReport = false;
  assert(yield* Effect.isFailure(acquire()));
  assert(yield* Effect.isFailure(acquire()));
  assert.equal((yield* demand()).status, 409);
  assert.equal(calls, 6);
  const firstPart = parts[0];
  assert(firstPart);
  yield* verifyCatalogOwnerClocks(firstPart, keepsPartsGaloreVin);
  console.log(
    JSON.stringify({
      bodySha256: sha256(html),
      membershipSha256: sha256(
        JSON.stringify(
          membership.map(({ vin, locationCode }) => JSON.stringify([vin, locationCode])).sort(),
        ),
      ),
      published: receipt.accepted,
      verifiedDefaultCount: total,
      directoryVehicles: expectedVins.length,
      predecessorRows: prior.total,
      predecessorActive: prior.active,
      failedDirectoryRolledBack: true,
      successDayRequests: 1,
      failureScenarios: 5,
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
  Effect.scoped(verify).pipe(
    Effect.provide(PgClient.layer({ url, maxConnections: 4, prepare: false })),
  ),
);
