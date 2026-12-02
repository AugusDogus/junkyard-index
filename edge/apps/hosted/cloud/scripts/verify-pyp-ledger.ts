import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { admit, admitPyp, finish } from "../src/crawl-budget/authority.ts";
import { openPypDay, readPypDay, sealPypDay } from "../src/crawl-budget/pyp-operator.ts";
import {
  pypAliases,
  type PypAdmission,
  type PypBooking,
} from "../src/crawl-budget/pyp-protocol.ts";
import type { Completion } from "../src/crawl-budget/protocol.ts";
import { createPypCrawlLedger } from "../src/migrations/pyp-crawl-ledger.ts";

const response = (status: number, retryAfter: string | null): Completion["outcome"] => ({
  kind: "response",
  status,
  challenge: false,
  retryAfter,
});

export const verifyPypLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createPypCrawlLedger;

  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;
  const start = Date.parse("2026-11-29T00:00:00Z");
  const hours = 3_600_000;
  const end = start + 24 * hours;
  const runId = crypto.randomUUID();
  const deploymentId = "dpl_fixture";
  const workflowRunId = "wrun_fixture";
  const policy = { dailyLimit: 5, pacingMs: 10, blockMs: 20 };

  const booking = {
    day: "2026-11-29",
    deploymentId,
    writerFrom: start + 7 * hours,
    writerUntil: end,
    host: policy,
    stores: ["1", "2"].map((yard) => ({
      yard,
      policy: { ...policy, dailyLimit: 2, pacingMs: 25, blockMs: 40 },
    })),
  } satisfies PypBooking;

  const attempt = (alias: string, yard: string | null, day = booking.day): PypAdmission => ({
    id: crypto.randomUUID(),
    day,
    runId,
    workflowRunId,
    deploymentId,
    yard,
    url: new URL(
      "https://" +
        alias +
        (yard === null
          ? "/inventory/"
          : "/DesktopModules/pyp_api/api/Inventory/Filter?store=" +
            yard +
            "&filter=&page=0&pageSize=500"),
    ),
  });

  const defer = { decision: "defer" };
  const send = { decision: "send", validForMs: 1000 };

  const terminal = (a: PypAdmission, outcome: Completion["outcome"]) =>
    finish("vercel", { id: a.id, outcome }, time);

  yield* clock.setTime(booking.writerFrom - 1);
  assert.equal(yield* openPypDay(booking, time), true);
  assert.equal(yield* openPypDay(booking, time), false);
  assert.equal(yield* readPypDay(booking.day), null);
  assert.deepEqual(yield* admitPyp(attempt(pypAliases[0], null), time), defer);
  yield* clock.adjust(1);

  yield* sql`INSERT INTO crawl_budget.scope (id, daily_limit, vercel_reserve, pacing_ms, block_ms)
    VALUES ('yard:unrelated-pyp', 10, 0, 1, 1), ('host:outside-pyp.invalid', 10, 0, 1, 1)`;
  yield* sql`INSERT INTO crawl_budget.inventory_route VALUES
    ('other', '1', 'host:outside-pyp.invalid', 'yard:pyp:1')`;

  const otherStore = {
    source: "other",
    id: crypto.randomUUID(),
    destination: {
      kind: "inventory" as const,
      localYard: "1",
      url: new URL("https://outside-pyp.invalid/inventory"),
    },
  };

  assert.deepEqual(yield* admit("cloudflare", otherStore, time), defer);

  for (const alias of pypAliases) {
    const host = "host:" + alias;
    yield* sql`INSERT INTO crawl_budget.scope (id, daily_limit, vercel_reserve, pacing_ms, block_ms)
      VALUES (${host}, 10, 0, 1, 1) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO crawl_budget.inventory_route VALUES ('other', '1', ${host}, 'yard:unrelated-pyp')`;

    for (const stack of ["vercel", "cloudflare"] as const)
      assert.deepEqual(
        yield* admit(
          stack,
          {
            source: "other",
            id: crypto.randomUUID(),
            destination: { kind: "inventory", localYard: "1", url: attempt(alias, "1").url },
          },
          time,
        ),
        defer,
      );
  }

  assert.deepEqual(
    yield* admitPyp({ ...attempt(pypAliases[0], null), deploymentId: "dpl_other" }, time),
    defer,
  );
  assert.deepEqual(yield* admitPyp(attempt(pypAliases[0], "unbooked"), time), defer);
  assert.deepEqual(
    yield* admitPyp({ ...attempt(pypAliases[0], "1"), url: attempt(pypAliases[0], "2").url }, time),
    defer,
  );

  const contenders = pypAliases.map((alias) => attempt(alias, "1"));

  const grants = yield* Effect.forEach(
    contenders,
    (request) => admitPyp(request, time).pipe(Effect.map((decision) => ({ request, decision }))),
    { concurrency: "unbounded" },
  );

  const [win, ...extra] = grants.filter(({ decision }) => decision.decision === "send");
  assert.ok(win);
  assert.equal(extra.length, 0);
  assert.deepEqual(yield* admitPyp(attempt(pypAliases[1], "2"), time), defer);
  assert.equal(
    yield* finish("cloudflare", { id: win.request.id, outcome: response(429, "2") }, time),
    false,
  );
  yield* clock.adjust(1);
  assert.equal(yield* terminal(win.request, response(429, "2")), true);
  assert.equal(yield* terminal(win.request, response(429, "2")), true);
  assert.equal(yield* terminal(win.request, response(200, null)), false);

  for (const alias of pypAliases)
    assert.deepEqual(yield* admitPyp(attempt(alias, "2"), time), { ...defer, waitMs: 2000 });

  yield* clock.adjust(1999);
  assert.deepEqual(yield* admitPyp(attempt(pypAliases[2], "1"), time), { ...defer, waitMs: 1 });
  yield* clock.adjust(1);
  const retry = attempt(pypAliases[2], "1");
  assert.deepEqual(yield* admitPyp(retry, time), send);
  assert.equal(yield* terminal(retry, { kind: "unanswered" }), true);
  yield* clock.adjust(25);
  assert.deepEqual(yield* admitPyp(attempt(pypAliases[3], "1"), time), defer);
  assert.deepEqual(
    yield* admitPyp({ ...attempt(pypAliases[3], "2"), workflowRunId: "wrun_other" }, time),
    defer,
  );
  const unsent = attempt(pypAliases[3], "2");
  assert.deepEqual(yield* admitPyp(unsent, time), send);
  assert.equal(yield* terminal(unsent, { kind: "unsent" }), true);

  yield* clock.setTime(end - 5000);
  const carry = attempt(pypAliases[1], null);
  assert.deepEqual(yield* admitPyp(carry, time), send);
  yield* clock.adjust(1);
  assert.equal(yield* terminal(carry, response(403, "36000")), true);
  yield* clock.setTime(end + 799_999);
  assert.equal(yield* sealPypDay(booking.day, time), false);
  yield* clock.adjust(1);
  assert.equal(yield* sealPypDay(booking.day, time), true);

  yield* sql`CREATE ROLE pyp_custody LOGIN`;
  yield* sql`GRANT USAGE ON SCHEMA crawl_budget TO pyp_custody`;
  yield* sql`GRANT SELECT ON crawl_budget.pyp_day, crawl_budget.pyp_day_scope,
    crawl_budget.pyp_attempt, crawl_budget.attempt, crawl_budget.attempt_yard TO pyp_custody`;
  const socket = yield* Config.String("TEST_PG_SOCKET");

  const independent = PgClient.layer({
    path: socket + "/.s.PGSQL.5432",
    username: "pyp_custody",
    database: "postgres",
    maxConnections: 1,
    prepare: false,
  });

  const readback = yield* readPypDay(booking.day).pipe(Effect.provide(independent));
  assert.ok(readback);
  assert.equal(readback.attempts, 4);
  assert.equal(readback.pendingAtClose, 0);
  assert.equal(readback.pendingAtOpen, 0);
  assert.equal(readback.unresolvedDeliveries, 0);
  assert.equal(readback.deploymentId, deploymentId);
  const scope = { dailyLimit: 2, pacingMs: 25, blockMs: 40, openingNextSendAt: 0 };
  assert.deepEqual(readback.ledger, {
    day: booking.day,
    sender: { stack: "vercel", source: "pyp", runId, workflowRunId, deploymentId },
    writerFrom: booking.writerFrom,
    writerUntil: booking.writerUntil,
    host: { ...policy, openingNextSendAt: 0, closingNextSendAt: end - 4999 + 10 * hours },
    stores: [
      { yard: "1", policy: { ...scope, closingNextSendAt: booking.writerFrom + 2026 } },
      { yard: "2", policy: { ...scope, closingNextSendAt: booking.writerFrom + 2051 } },
    ],
    attempts: [
      {
        id: win.request.id,
        stack: "vercel",
        host: win.request.url.hostname,
        yard: "1",
        admittedAt: booking.writerFrom,
        finishedAt: booking.writerFrom + 1,
        outcome: response(429, "2"),
      },
      {
        id: retry.id,
        stack: "vercel",
        host: retry.url.hostname,
        yard: "1",
        admittedAt: booking.writerFrom + 2001,
        finishedAt: booking.writerFrom + 2001,
        outcome: { kind: "unanswered" },
      },
      {
        id: unsent.id,
        stack: "vercel",
        host: unsent.url.hostname,
        yard: "2",
        admittedAt: booking.writerFrom + 2026,
        finishedAt: booking.writerFrom + 2026,
        outcome: { kind: "unsent" },
      },
      {
        id: carry.id,
        stack: "vercel",
        host: carry.url.hostname,
        yard: null,
        admittedAt: end - 5000,
        finishedAt: end - 4999,
        outcome: response(403, "36000"),
      },
    ],
  });

  const next = {
    ...booking,
    day: "2026-11-30",
    writerFrom: end + 7 * hours,
    writerUntil: end + 24 * hours,
  };

  assert.equal(yield* openPypDay(next, time), true);
  yield* clock.setTime(next.writerFrom);
  const opening = attempt(pypAliases[0], "2", next.day);
  assert.deepEqual(yield* admitPyp(opening, time), { ...defer, waitMs: 3 * hours - 4999 });
  yield* clock.adjust(3 * hours - 4999);
  assert.deepEqual(yield* admitPyp(opening, time), send);
  yield* clock.setTime(next.writerUntil + 800_000);
  assert.equal(yield* sealPypDay(next.day, time), false);
  assert.equal(yield* terminal(opening, response(200, null)), true);
  assert.equal(yield* sealPypDay(next.day, time), true);
  const late = yield* readPypDay(next.day).pipe(Effect.provide(independent));
  assert.equal(late?.pendingAtClose, 1);

  // An old transport may have reached a booked store through another host.
  // The independent reader includes that shared scope even if current admission denies it.
  const foreign = crypto.randomUUID();
  const recordedAt = new Date(next.writerFrom + 1).toISOString();
  yield* sql`INSERT INTO crawl_budget.attempt
    (id, stack, host_scope, yard_scope, admitted_at, finished_at, outcome)
    VALUES (${foreign}, 'cloudflare', 'host:outside-pyp.invalid', 'yard:pyp:1',
      ${recordedAt}::timestamptz, ${recordedAt}::timestamptz, '{"kind":"unanswered"}')`;
  const contaminated = yield* readPypDay(next.day).pipe(Effect.provide(independent));
  assert.equal(contaminated?.unresolvedDeliveries, 1);
  yield* Effect.logInfo(
    "PYP authority verified all four aliases, single deployment and workflow, shared retry, store cap, midnight carry and read-only closure.",
  );
});
