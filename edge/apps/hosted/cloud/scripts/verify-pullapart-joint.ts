import { PgClient } from "@effect/sql-pg";
import { Config, Schema } from "effect";
import assert from "node:assert/strict";
import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { admit } from "../src/crawl-budget/authority.ts";
import { jointDocument } from "../src/joint-demand/document.ts";
import { decodeOrdinaryDemand, type OrdinaryDemand } from "../src/joint-demand/protocol.ts";
import { sha256 } from "../src/native-archive/body.ts";
import { requestHash } from "../src/pullapart/receipt.ts";

const verifyPullapartJoint = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const day = new Date().toISOString().slice(0, 10);
  const run = crypto.randomUUID();
  const workerRunId = crypto.randomUUID();
  const blobs = new Map<string, Uint8Array>();

  const archive = {
    createIfAbsent: (key: string, value: Uint8Array) =>
      Effect.sync(() => {
        if (!blobs.has(key)) blobs.set(key, value.slice());
      }),
    readIfSize: (key: string, n: number) =>
      Effect.sync(() => {
        const v = blobs.get(key);

        return v?.length === n ? v : null;
      }),
  };

  const directory = pullapartRequest.locations();
  const search = pullapartRequest.search(7, 2);
  const image = pullapartRequest.image({ locID: 7, ticketID: 1, lineID: 2 });
  const tomorrow = String(new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10));
  // The standalone archive fixture has its own historical day. Keep that evidence intact.
  const previous = yield* sql`SELECT 1 FROM crawl_budget.pullapart_day WHERE day=${day}::date`;

  if (previous.length)
    throw Error(
      "Joint dispatch requires an empty test day; run it in a fresh disposable database.",
    );
  yield* sql`INSERT INTO crawl_budget.pullapart_day(day,mode,worker_run,baseline_sha256) VALUES(${day}::date,'paired',${workerRunId}::uuid,${sha256("synthetic-census")})`;
  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES('yard:joint-test',2,2,1,5000)`;

  for (const r of [directory, search, image]) {
    const host = "host:" + new URL(r.url).hostname;
    yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES(${host},1,1,1,5000)`;
    yield* sql`INSERT INTO crawl_budget.native_host VALUES('pullapart',${host},null)`;

    if (r.yard)
      yield* sql`INSERT INTO crawl_budget.inventory_route VALUES('pullapart',${r.yard},${host},'yard:joint-test')`;
    yield* sql`INSERT INTO crawl_budget.native_route VALUES('pullapart',${host},${r.method},${sha256(r.url)},${sha256(r.body ?? "")},
      ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(r.yard ? [r.yard] : [])}::jsonb)))`;
  }

  const client = (request: typeof directory, locator: OrdinaryDemand["locator"]) =>
    decodeOrdinaryDemand({
      source: "pullapart",
      day,
      ordinaryRunId: run,
      workerRunId,
      workflowRunId: "wrun_synthetic",
      checkpoint: { locationId: 0, makeId: 0 },
      locator,
      requestHash: requestHash(day, request),
    });

  const calls: string[] = [];

  const send = async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, "manual");

    if (url === search.url) assert.equal(init.body, search.body);

    return new Response(url === image.url ? null : "[]", {
      status: url === image.url ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  };

  for (const [r, locator] of [
    [directory, { kind: "locations" }],
    [search, { kind: "search", locationId: 7, makeId: 2 }],
    [image, { kind: "image", locationId: 7, ticketId: 1, lineId: 2 }],
  ] as const) {
    const demand = yield* client(r, locator);
    const wrongWorker = { side: "worker" as const, workerRunId: crypto.randomUUID() };
    assert.equal((yield* jointDocument(day, r, wrongWorker, archive, send)).kind, "fenced");
    assert.equal(
      (yield* jointDocument(
        day,
        r,
        { side: "ordinary", demand: { ...demand, workerRunId: crypto.randomUUID() } },
        archive,
        send,
      )).kind,
      "fenced",
    );
    const ordinary = jointDocument(day, r, { side: "ordinary", demand }, archive, send);
    const worker = jointDocument(day, r, { side: "worker", workerRunId }, archive, send);
    assert.equal((yield* ordinary).kind, "waiting");
    assert.equal(calls.includes(r.url), false);
    yield* Effect.all(
      Array.from({ length: 16 }, (_, i) => (i % 2 ? worker : ordinary)),
      { concurrency: 16 },
    );

    const a = yield* ordinary,
      b = yield* worker;

    assert.ok(a.kind === "document" && b.kind === "document");
    assert.deepEqual(a, b);
    assert.equal(a.status, r.kind === "image" ? 404 : 200);
    assert.equal(calls.filter((url) => url === r.url).length, 1);
    assert.equal(
      (yield* jointDocument(
        day,
        r,
        { side: "ordinary", demand: { ...demand, ordinaryRunId: crypto.randomUUID() } },
        archive,
        send,
      )).kind,
      "fenced",
    );
  }

  assert.equal(calls.length, 3);
  assert.equal(blobs.size, 2);

  const budget =
    yield* sql`SELECT used,candidate_used FROM crawl_budget.scope WHERE id='yard:joint-test'`;

  assert.deepEqual(
    budget.map((r) => [r.used, r.candidate_used]),
    [[2, 0]],
  );

  const charges =
    yield* sql`SELECT count(*)::int AS n FROM crawl_budget.attempt a JOIN crawl_budget.pullapart_slot s ON s.attempt_id=a.id WHERE s.day=${day}::date AND a.stack='cloudflare' AND a.finished_at IS NOT NULL AND s.accepted`;

  assert.equal(charges[0]?.n, 3);
  yield* sql`UPDATE crawl_budget.pullapart_day SET mode='fenced' WHERE day=${day}::date`;
  const demand = yield* client(directory, { kind: "locations" });
  assert.equal(
    (yield* jointDocument(day, directory, { side: "ordinary", demand }, archive, send)).kind,
    "fenced",
  );
  assert.equal(
    (yield* jointDocument(tomorrow, directory, { side: "worker", workerRunId }, archive, send))
      .kind,
    "fenced",
  );

  const blocked = yield* admit("vercel", {
    id: crypto.randomUUID(),
    source: "pullapart",
    destination: { kind: "discovery", method: "GET", url: new URL(directory.url) },
  });

  assert.equal(blocked.decision, "defer");
  assert.equal(calls.length, 3);
  yield* Effect.logInfo(
    "Pull-A-Part joint fixture: 48 concurrent calls, 3 simulated sends, 3 permanent charges, 2 retained bodies, 1 negative, 0 additional sends after fencing.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const path = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/)),
        ),
      ),
    );

    yield* verifyPullapartJoint.pipe(
      Effect.provide(
        PgClient.layer({
          path: path + "/.s.PGSQL.5432",
          database: "postgres",
          maxConnections: 16,
          prepare: false,
        }),
      ),
      Effect.scoped,
    );
  }),
);
