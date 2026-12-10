import assert from "node:assert/strict";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { admit, admitRow52Slot, finish } from "../src/crawl-budget/authority.ts";
import type { GroupAdmission } from "../src/crawl-budget/protocol.ts";
import { createRow52Day } from "../src/migrations/row52-day.ts";
import { type NativeArchive, sha256 } from "../src/native-archive/body.ts";
import { row52Attempt } from "../src/row52/slot.ts";
import { acquireRow52WorkerChunk } from "../src/row52/worker-chunk.ts";

export const verifyRow52Dispatch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createRow52Day;
  const day = new Date().toISOString().slice(0, 10);
  const runId = crypto.randomUUID();

  const demand = {
    day,
    runId,
    ordinal: 0,
    before: { afterLocationId: 0, locationIds: [], skip: 0 },
  };

  const url =
    "https://api.row52.com/odata/Locations/Row52.Search(postalCode='null',%20distance=0)?$filter=isPublishable%20eq%20true&$orderby=name%20asc&$count=true&$top=100&$skip=0";

  const slot = { ...demand, index: 0, url, localYards: [] };
  const native = yield* row52Attempt(slot);

  const ordinary: GroupAdmission = {
    id: crypto.randomUUID(),
    source: "row52",
    destination: { kind: "group", method: "GET", localYards: [], url: new URL(url) },
    native: { requestBodySha256: sha256(""), runId, logicalKeySha256: native.logicalKeySha256 },
  };

  yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms)
    VALUES ('host:api.row52.com',100,0,1,60000)`;
  yield* sql`INSERT INTO crawl_budget.native_host VALUES ('row52','host:api.row52.com',NULL)`;
  yield* sql`INSERT INTO crawl_budget.native_route VALUES
    ('row52','host:api.row52.com','GET',${sha256(url)},${sha256("")},ARRAY[]::text[])`;
  assert.equal((yield* admitRow52Slot(slot)).grant.decision, "defer");
  const ordinaryDay = Effect.succeed(Date.parse(day + "T12:00:00Z") - 86400000);
  assert.equal((yield* admit("vercel", ordinary, ordinaryDay)).decision, "send");
  assert(
    yield* finish(
      "vercel",
      {
        id: ordinary.id,
        outcome: { kind: "response", status: 200, retryAfter: null, challenge: false },
      },
      ordinaryDay,
    ),
  );
  const yesterday = new Date(yield* ordinaryDay).toISOString().slice(0, 10);
  assert.equal(
    (yield* admitRow52Slot({ ...slot, day: yesterday }, ordinaryDay)).grant.decision,
    "defer",
  );
  // Repeating yesterday's completed attempt cannot claim an unassigned date.
  assert.equal((yield* admit("vercel", ordinary)).decision, "defer");
  const unassigned = yield* sql`SELECT day FROM crawl_budget.row52_day WHERE day=${day}::date`;
  assert.equal(unassigned.length, 0);
  yield* sql`INSERT INTO crawl_budget.row52_day VALUES (${day}::date,'cloudflare',${runId}::uuid)`;
  assert.equal(
    (yield* admit("vercel", { ...ordinary, id: crypto.randomUUID() })).decision,
    "defer",
  );
  assert.equal(
    (yield* admit("cloudflare", { ...ordinary, id: crypto.randomUUID() })).decision,
    "defer",
  );
  assert.equal(
    (yield* admitRow52Slot({ ...slot, runId: crypto.randomUUID() })).grant.decision,
    "defer",
  );
  assert.equal((yield* admitRow52Slot({ ...slot, day: yesterday })).grant.decision, "defer");
  const objects = new Map<string, Uint8Array>();

  const archive: NativeArchive<never> = {
    createIfAbsent: (key, bytes) =>
      Effect.sync(() => {
        if (!objects.has(key)) objects.set(key, bytes);
      }),
    readIfSize: (key, size) =>
      Effect.sync(() => {
        const bytes = objects.get(key);

        return bytes?.length === size ? bytes : null;
      }),
  };

  let sends = 0;

  const send = async (target: string, init: RequestInit) => {
    sends++;
    assert.equal(target, url);
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "GET");
    const r = Response.json({ "@odata.context": "test", "@odata.count": 0, value: [] });
    Object.defineProperty(r, "url", { value: target });

    return r;
  };

  const get = () => acquireRow52WorkerChunk(demand, [], archive, send);
  const race = yield* Effect.all([Effect.result(get()), Effect.result(get())], { concurrency: 2 });
  assert(race.some(Result.isSuccess));
  const recovered = yield* get();
  assert.equal(recovered.complete, true);
  assert.equal(recovered.receipts.length, 1);
  assert.equal(recovered.receipts[0]?.attempt.attemptId, native.attemptId);
  assert.equal(sends, 1);
  const wrongCursor = { ...demand, before: { ...demand.before, afterLocationId: 1 } };
  assert(
    Result.isFailure(yield* Effect.result(acquireRow52WorkerChunk(wrongCursor, [], archive, send))),
  );
  const unavailable: NativeArchive<never> = { ...archive, readIfSize: () => Effect.succeed(null) };
  assert(
    Result.isFailure(yield* Effect.result(acquireRow52WorkerChunk(demand, [], unavailable, send))),
  );
  assert.equal(sends, 1);
  // A different ordinal legitimately rereads the directory. Simulate losing the
  // grant before dispatch and prove that rerunning that ordinal cannot send.
  const later = { ...slot, ordinal: 1 };
  yield* Effect.sleep("5 millis");
  const pending = yield* admitRow52Slot(later);
  assert.equal(pending.grant.decision, "send");
  assert(
    Result.isFailure(
      yield* Effect.result(acquireRow52WorkerChunk({ ...demand, ordinal: 1 }, [], archive, send)),
    ),
  );
  assert(
    yield* finish("cloudflare", { id: pending.attempt.attemptId, outcome: { kind: "unsent" } }),
  );
  assert(
    Result.isFailure(
      yield* Effect.result(acquireRow52WorkerChunk({ ...demand, ordinal: 1 }, [], archive, send)),
    ),
  );
  assert.equal(sends, 1);
  // A failure to retain the response consumes the slot. A retry cannot repair
  // the missing archive by dispatching the supplier request a second time.
  yield* Effect.sleep("5 millis");
  const missing = { ...demand, ordinal: 2 };
  assert(
    Result.isFailure(yield* Effect.result(acquireRow52WorkerChunk(missing, [], unavailable, send))),
  );
  assert(
    Result.isFailure(yield* Effect.result(acquireRow52WorkerChunk(missing, [], archive, send))),
  );
  assert.equal(sends, 2);

  const [usage] =
    yield* sql`SELECT used,candidate_used FROM crawl_budget.scope WHERE id='host:api.row52.com'`;

  assert.deepEqual(usage, { used: 3, candidate_used: 3 });
});
