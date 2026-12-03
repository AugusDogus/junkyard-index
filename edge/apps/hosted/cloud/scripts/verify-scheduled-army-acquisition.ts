import assert from "node:assert/strict";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { armyAttemptId } from "../src/single-catalog/army-document.ts";
import {
  recoverArmyDocument,
  ordinaryArmyDocument,
  scheduledArmyDocument,
} from "../src/single-catalog/army-acquisition.ts";
import { armyAcquisitionFixture } from "./verify-army-acquisition.ts";

export const verifyScheduledArmyAcquisition = Effect.fnUntraced(function* (html: string) {
  const sql = yield* SqlClient.SqlClient;

  const { day, archive, send, sends, objects, marker, owner, demand } =
    yield* armyAcquisitionFixture(html);

  const winner = { day, runId: armyAttemptId(day) };
  const clock = yield* TestClock.make();
  const opening = Date.parse(day + "T07:00:00Z");

  const scheduled = scheduledArmyDocument(day, archive, send).pipe(
    Effect.provideService(Clock.Clock, clock),
  );

  yield* clock.setTime(opening);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  objects.set(marker, owner);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  objects.set(
    marker,
    Buffer.from(
      JSON.stringify({ day, source: "army", yard: "lima", stack: "cloudflare", trigger: "cron" }),
    ),
  );
  assert.equal((yield* ordinaryArmyDocument(demand, archive, send)).status, 409);
  assert.equal((yield* ordinaryArmyDocument(winner, archive, send)).status, 409);
  assert.equal(yield* Effect.isFailure(scheduled), true);

  yield* sql`INSERT INTO inventory.source_pause(singleton,captured_at,owner_paused,flag_paused)
    VALUES(true,${opening},'["army"]','[]')`;
  assert.equal(yield* Effect.isFailure(scheduled), true);
  yield* sql`UPDATE inventory.source_pause SET owner_paused='[]',captured_at=${opening - 86_400_000}`;
  assert.equal(yield* Effect.isFailure(scheduled), true);
  yield* sql`UPDATE inventory.source_pause SET captured_at=${opening - 1}`;
  yield* clock.setTime(opening - 1);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  yield* clock.setTime(opening);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  assert.equal(sends(), 0);

  yield* sql`UPDATE crawl_budget.scope SET daily_limit=1 WHERE id='host:armysauto.com'`;

  const delivered = yield* Effect.all([Effect.isSuccess(scheduled), Effect.isSuccess(scheduled)], {
    concurrency: 2,
  });

  assert.ok(delivered.includes(true));
  yield* scheduled;
  assert.equal((yield* recoverArmyDocument(winner, archive)).status, 200);
  assert.equal((yield* recoverArmyDocument(demand, archive)).status, 409);
  assert.equal(sends(), 1);
  assert.deepEqual(
    yield* sql`SELECT id,used,candidate_used FROM crawl_budget.scope WHERE
    id IN ('host:armysauto.com','yard:army:lima') ORDER BY id`,
    [
      { id: "host:armysauto.com", used: 1, candidate_used: 1 },
      { id: "yard:army:lima", used: 1, candidate_used: 1 },
    ],
  );

  return { archive, winner, objects, marker };
});
