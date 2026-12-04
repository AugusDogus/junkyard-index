import assert from "node:assert/strict";
import { decodeReport, type CrawlReport } from "@junkyard-index/crawl-evidence";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { armyAttemptId } from "../src/single-catalog/army-document.ts";
import {
  type ArmyReportWriter,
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

  const reports: (typeof CrawlReport.Type)[] = [];

  const write: ArmyReportWriter = (report, attemptId) =>
    Effect.gen(function* () {
      assert.equal(attemptId, winner.runId);
      reports.push(yield* decodeReport(report).pipe(Effect.orDie));

      return true;
    });

  const scheduled = scheduledArmyDocument(day, archive, write, send).pipe(
    Effect.provideService(Clock.Clock, clock),
  );

  yield* clock.setTime(opening);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  objects.set(marker, owner);
  assert.equal(yield* Effect.isFailure(scheduled), true);

  const cronOwner = Buffer.from(
    JSON.stringify({ day, source: "army", yard: "lima", stack: "cloudflare", trigger: "cron" }),
  );

  objects.set(marker, cronOwner);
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

  assert.equal(reports.length, 0);

  const cases = [
    { status: 429, challenge: false, stored: true },
    { status: 200, challenge: true, stored: true },
    { status: 403, challenge: false, stored: false },
    { status: 0, challenge: false, stored: true },
    { status: 200, challenge: false, stored: false },
  ];

  const ids = new Set<string>();

  for (const { status, challenge, stored } of cases) {
    // Roll back each fixture admission so every outcome exercises the same UTC day.
    const rolledBack = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          let calls = 0;

          const transport = async (target: string) => {
            calls++;

            if (!status) throw Error("fixture connection closed");
            const headers = new Headers({ "content-type": "text/html", "retry-after": "3600" });

            if (challenge) headers.set("cf-mitigated", "challenge");
            const response = new Response(html, { status, headers });
            Object.defineProperty(response, "url", { value: target });

            return response;
          };

          const run = scheduledArmyDocument(
            day,
            archive,
            (report, attemptId) => write(report, attemptId).pipe(Effect.as(stored)),
            transport,
          ).pipe(Effect.provideService(Clock.Clock, clock));

          const before = reports.length;
          assert.equal(yield* Effect.isFailure(run), true);
          assert.equal(yield* Effect.isFailure(run), true);
          assert.equal(calls, 1);
          assert.equal(reports.length, before + 1);
          const report = reports[before];
          assert.ok(report);
          assert.ok(!ids.has(report.id));
          ids.add(report.id);

          const observation = status
            ? { kind: "response", status, challenge }
            : { kind: "unanswered" };

          assert.deepEqual(report.rows, [
            {
              utcDay: Math.floor(opening / 86_400_000),
              host: "armysauto.com",
              yard: "lima",
              transport: "http",
              outcome: observation,
              count: 1,
            },
          ]);
          assert.deepEqual(
            yield* sql`SELECT outcome FROM crawl_budget.attempt WHERE id=${winner.runId}`,
            [
              {
                outcome: status ? { ...observation, retryAfter: "3600" } : observation,
              },
            ],
          );

          if (status === 429 || status === 403 || challenge)
            assert.deepEqual(
              yield* sql`SELECT count(*)::int AS n FROM crawl_budget.scope
          WHERE id IN ('host:armysauto.com','yard:army:lima') AND next_send_at > now() + interval '59 minutes'`,
              [{ n: 2 }],
            );
          assert.equal((yield* recoverArmyDocument(winner, archive)).status, 409);

          return yield* Effect.fail("reset fixture" as const);
        }),
      )
      .pipe(Effect.flip);

    assert.equal(rolledBack, "reset fixture");
  }

  const before = reports.length;

  objects.delete(marker);
  assert.equal(yield* Effect.isFailure(scheduled), true);
  assert.equal(sends(), 0);
  assert.equal(reports.length, before);

  yield* clock.setTime(opening + 5 * 60_000);
  objects.set(marker, cronOwner);

  const delivered = yield* Effect.all([Effect.isSuccess(scheduled), Effect.isSuccess(scheduled)], {
    concurrency: 2,
  });

  assert.ok(delivered.includes(true));
  yield* scheduled;
  assert.equal((yield* recoverArmyDocument(winner, archive)).status, 200);
  assert.equal((yield* recoverArmyDocument(demand, archive)).status, 409);
  assert.equal(sends(), 1);
  assert.equal(reports.length, before + 1);
  const report = reports[before];
  assert.ok(report);
  assert.ok(!ids.has(report.id));
  assert.equal(report.source, "army");
  assert.equal(report.stack, "cloudflare");
  assert.deepEqual(report.rows[0]?.outcome, { kind: "response", status: 200, challenge: false });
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
