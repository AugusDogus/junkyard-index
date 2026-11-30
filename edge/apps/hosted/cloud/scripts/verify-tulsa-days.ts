import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  TulsaControlUrls,
  type TulsaDocumentReceipt,
} from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import {
  admit,
  admitTulsaPair,
  admitTulsaFallback,
  finish,
} from "../src/crawl-budget/authority.ts";
import { verifyTulsaPairedInventory } from "./verify-tulsa-paired-inventory.ts";
import { registerTulsaDemand } from "../src/tulsa/pairing.ts";
import { finishTulsaSlot, sealTulsaDay } from "../src/tulsa/receipts.ts";

const keys = [
  "r3-chase-root",
  "r3-chase-yard",
  "r3-chase-inventory",
  "r3-chase-closing-inventory",
  "r3-chase-closing-yard",
  "r3-chase-closing-owner",
] as const;

const historical = Schema.Struct({
  key: Schema.Literals(keys),
  sha256: Schema.String,
  bytes: Schema.Natural,
  startedAt: Schema.String,
  completedAt: Schema.String,
});

async function observations(root: string | undefined) {
  if (!root)
    return TulsaControlUrls.map((url, i) => {
      const body = Buffer.from("fixture-" + i);

      return {
        url,
        sha256: createHash("sha256").update(body).digest("hex"),
        bytes: body.length,
        duration: 2000,
      };
    });

  const proof = Schema.decodeUnknownSync(
    Schema.Struct({ responseHashes: Schema.Array(historical) }),
  )(await Bun.file(join(root, "chasencars-root-verification.json")).json());

  assert.equal(proof.responseHashes.length, 6);

  return Promise.all(
    TulsaControlUrls.map(async (url, ordinal) => {
      const key = keys[ordinal];
      const row = proof.responseHashes.find((r) => r.key === key);
      assert.ok(key && row);
      const base = join(root, "research", "ks_ok_nm_tx", "evidence", key);

      const receipt = Schema.decodeUnknownSync(
        Schema.Struct({
          url: Schema.String,
          status: Schema.Literal(200),
          bodyComplete: Schema.Literal(true),
          startedAt: Schema.String,
          completedAt: Schema.String,
        }),
      )(await Bun.file(base + ".json").json());

      assert.equal(receipt.url, url);
      assert.equal(receipt.startedAt, row.startedAt);
      assert.equal(receipt.completedAt, row.completedAt);
      const native = await Bun.file(base + ".body").bytes();
      assert.equal(createHash("sha256").update(native).digest("hex"), row.sha256);
      assert.equal(native.byteLength, row.bytes);
      const duration = Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt);
      assert.ok(duration > 0 && duration < 20_000);

      return { url, sha256: row.sha256, bytes: row.bytes, duration };
    }),
  );
}

const admission = (url: string, id: string = crypto.randomUUID()) => ({
  id,
  source: "chasencars",
  destination: { kind: "inventory" as const, localYard: "tulsa", url: new URL(url) },
});

const successful = (id: string) => ({
  id,
  outcome: { kind: "response" as const, status: 200, retryAfter: null, challenge: false },
});

export const verifyTulsaDays = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;
  const rows = yield* Effect.promise(() => observations(process.env.TULSA_TEST_ARCHIVE));

  const day = "2026-11-15",
    workerStart = Date.parse(day + "T07:00:00Z"),
    ordinaryRun = crypto.randomUUID();

  yield* clock.setTime(workerStart);
  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES ('host:chasencarsauto.com',6,6,1600,5000),('yard:tulsa',6,6,1600,5000)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('chasencars','tulsa','host:chasencarsauto.com','yard:tulsa')`;
  const physical: TulsaDocumentReceipt[] = [];
  const worker = { side: "cloudflare", startedAt: workerStart } as const;
  const ordinary = { side: "vercel", runId: ordinaryRun } as const;
  assert.deepEqual(yield* admit("vercel", admission(TulsaControlUrls[0]), time), {
    decision: "defer",
  });
  assert.deepEqual(
    yield* registerTulsaDemand({ day, ordinal: 1, url: TulsaControlUrls[1] }, ordinary, time),
    { state: "waiting" },
  );

  for (const [ordinal, row] of rows.entries()) {
    const demand = { day, ordinal, url: row.url };
    const first = yield* registerTulsaDemand(demand, ordinal % 2 === 0 ? worker : ordinary, time);
    assert.equal(first.state, "waiting");
    const bound = yield* registerTulsaDemand(demand, ordinal % 2 === 0 ? ordinary : worker, time);
    assert.ok(bound.state === "paired");
    assert.equal(bound.ordinaryRun, ordinaryRun);
    assert.equal(bound.workerStart, workerStart);
    const attempt = admission(row.url, bound.attempt);
    const pair = { day, ordinal, workerStart };
    assert.equal((yield* admitTulsaPair(admission(row.url), pair, time)).decision, "defer");

    if (ordinal === 0) {
      yield* sql`UPDATE crawl_budget.scope SET pacing_ms=1599 WHERE id='yard:tulsa'`;
      assert.equal((yield* admitTulsaPair(attempt, pair, time)).decision, "defer");
      yield* sql`UPDATE crawl_budget.scope SET pacing_ms=1600,vercel_reserve=5 WHERE id='yard:tulsa'`;
      assert.equal((yield* admitTulsaPair(attempt, pair, time)).decision, "defer");
      yield* sql`UPDATE crawl_budget.scope SET vercel_reserve=6 WHERE id='yard:tulsa'`;
    }

    const winners = yield* Effect.forEach(
      Array.from({ length: 12 }),
      () => admitTulsaPair(attempt, pair, time),
      { concurrency: 12 },
    );

    assert.equal(winners.filter((r) => r.decision === "send").length, 1);
    const sentAt = yield* time;
    yield* clock.adjust(row.duration);
    const receipt = { bytes: row.bytes, sha256: row.sha256, sentAt, receivedAt: yield* time };
    const stored = { demand, completion: successful(bound.attempt), receipt };
    assert.ok(yield* finishTulsaSlot(stored, time));
    assert.ok(yield* finishTulsaSlot(stored, time));
    assert.deepEqual(
      yield* registerTulsaDemand(demand, { side: "vercel", runId: crypto.randomUUID() }, time),
      { state: "fenced" },
    );
    assert.equal((yield* admitTulsaPair(attempt, pair, time)).decision, "defer");
    const closed = yield* registerTulsaDemand(demand, ordinary, time);
    assert.ok(closed.state === "paired");
    assert.equal(closed.sha256, receipt.sha256);
    assert.equal(closed.bytes, receipt.bytes);
    physical.push({
      ordinal,
      url: row.url,
      attempt: bound.attempt,
      sha256: row.sha256,
      bytes: row.bytes,
    });
    yield* clock.adjust(1600);
  }

  assert.deepEqual(yield* sql`SELECT used,candidate_used FROM crawl_budget.scope ORDER BY id`, [
    { used: 6, candidate_used: 0 },
    { used: 6, candidate_used: 0 },
  ]);
  const altered = physical.map((r) => (r.ordinal === 2 ? { ...r, sha256: "0".repeat(64) } : r));
  assert.ok(yield* Effect.isFailure(sealTulsaDay(day, workerStart, ordinaryRun, altered)));
  assert.ok(
    yield* Effect.isFailure(
      sql.withTransaction(
        sealTulsaDay(day, workerStart, ordinaryRun, physical).pipe(
          Effect.andThen(Effect.fail("fixture publication rollback")),
        ),
      ),
    ),
  );
  assert.deepEqual(yield* sql`SELECT sealed FROM crawl_budget.tulsa_day WHERE day=${day}::date`, [
    { sealed: false },
  ]);

  if (process.env.TULSA_TEST_ARCHIVE) {
    yield* verifyTulsaPairedInventory(
      process.env.TULSA_TEST_ARCHIVE,
      { day, workerStart, ordinaryRun, receipts: physical },
      keys,
    );
  }

  yield* sql.withTransaction(sealTulsaDay(day, workerStart, ordinaryRun, physical));
  yield* sql.withTransaction(sealTulsaDay(day, workerStart, ordinaryRun, physical));
  assert.deepEqual(yield* sql`SELECT sealed FROM crawl_budget.tulsa_day WHERE day=${day}::date`, [
    { sealed: true },
  ]);

  const blockedDay = "2026-11-16",
    start = Date.parse(blockedDay + "T23:59:54Z");

  yield* clock.setTime(start);
  yield* sql`INSERT INTO crawl_budget.tulsa_day(day,mode) VALUES(${blockedDay}::date,'paired'),('2026-11-17','vercel-only')`;
  const demand = { day: blockedDay, ordinal: 0, url: TulsaControlUrls[0] };
  yield* registerTulsaDemand(demand, ordinary, time);

  const stalled = yield* registerTulsaDemand(
    demand,
    { side: "cloudflare", startedAt: start },
    time,
  );

  assert.ok(stalled.state === "paired");
  const attempt = admission(demand.url, stalled.attempt);
  const pair = { day: blockedDay, ordinal: 0, workerStart: start };
  assert.equal((yield* admitTulsaPair(attempt, pair, time)).decision, "send");
  yield* clock.adjust(1200);
  assert.equal((yield* admitTulsaPair(attempt, pair, time)).decision, "defer");
  assert.ok(
    !(yield* finishTulsaSlot(
      {
        demand,
        completion: {
          id: stalled.attempt,
          outcome: { kind: "response", status: 429, retryAfter: "20", challenge: false },
        },
        receipt: null,
      },
      time,
    )),
  );
  assert.deepEqual(yield* registerTulsaDemand(demand, ordinary, time), { state: "fenced" });
  yield* clock.setTime(Date.parse("2026-11-17T00:00:00Z"));

  const fallback = admission(TulsaControlUrls[0]),
    fallbackRun = crypto.randomUUID();

  assert.equal((yield* admit("vercel", fallback, time)).decision, "defer");
  assert.equal(
    (yield* admitTulsaFallback(fallback, "2026-11-17", fallbackRun, time)).decision,
    "defer",
  );
  yield* clock.adjust(16000);
  assert.equal(
    (yield* admitTulsaFallback(fallback, "2026-11-17", fallbackRun, time)).decision,
    "send",
  );
  assert.ok(yield* finish("vercel", successful(fallback.id), time));
  yield* clock.adjust(1600);
  assert.equal(
    (yield* admitTulsaFallback(admission(TulsaControlUrls[1]), "2026-11-17", ordinaryRun, time))
      .decision,
    "defer",
  );
  yield* Effect.logInfo("Tulsa dispatch rehearsal passed", {
    documents: rows.length,
    bytes: rows.reduce((n, r) => n + r.bytes, 0),
    durationsMs: rows.map((r) => r.duration),
    contendersPerSlot: 12,
    liveDays: 0,
  });
});
