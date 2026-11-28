import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import {
  AlertStatus,
  DELIVERY_STALE_AFTER_MS,
  RECENT_INTENT_LOOKBACK_MS,
  type AlertStatusInputs,
} from "./alert-status";
import type { RecentNotificationIntents } from "./notification-intent-outcome";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const LEASE_MS = 15 * MINUTE;
// Ingestion days start at 07:00 UTC; the alert deadline is 18:00 UTC.
const morning = new Date("2026-11-20T10:00:00Z");
const evening = new Date("2026-11-20T20:30:00Z");
const utc = (time: string) => new Date(`2026-11-${time}Z`);

const yesterdaysCheck = { day: "2026-11-19", startedAt: utc("19T16:00:00") };
const enabled: AlertStatusInputs = {
  mode: "enabled",
  lastCompletedDay: "2026-11-19",
  openedChecks: [yesterdaysCheck],
  oldestDeliverableAt: null,
  recentIntents: { since: utc("19T04:00:00"), groups: [], recipients: 0 },
};

type Group = RecentNotificationIntents["groups"][number];
function group(status: string, extra: Partial<Group> = {}): Group {
  return {
    status,
    channel: "email",
    cancelReason: null,
    repeatedFailures: false,
    intents: 1,
    ...extra,
  };
}
const cancelled = (cancelReason: string | null, extra: Partial<Group> = {}) =>
  group("cancelled", { cancelReason, ...extra });
function withIntents(groups: Group[], recipients = 2): AlertStatusInputs {
  return {
    ...enabled,
    recentIntents: { since: utc("19T04:00:00"), groups, recipients },
  };
}
const problemsOf = (status: ReturnType<typeof AlertStatus.evaluate>) =>
  status.status === "paused" ? [] : status.problems;

describe("AlertStatus.evaluate", () => {
  test("paused alerts are reported, not judged", () => {
    expect(
      AlertStatus.evaluate(
        { ...enabled, mode: "disabled", lastCompletedDay: "2026-11-01" },
        evening,
      ),
    ).toEqual({ status: "paused", lastCompletedDay: "2026-11-01" });
  });

  test("expects yesterday's check until today's is overdue, then today's", () => {
    expect(AlertStatus.evaluate(enabled, morning)).toMatchObject({
      status: "healthy",
      expectedDay: "2026-11-19",
    });
    expect(
      AlertStatus.evaluate(
        { ...enabled, lastCompletedDay: "2026-11-18" },
        morning,
      ),
    ).toMatchObject({ status: "unhealthy", expectedDay: "2026-11-19" });
    // Today's check, once opened, must finish within 2 hours after 20:00 UTC.
    expect(
      AlertStatus.evaluate(
        {
          ...enabled,
          openedChecks: [
            yesterdaysCheck,
            { day: "2026-11-20", startedAt: utc("20T16:00:00") },
          ],
        },
        evening,
      ),
    ).toMatchObject({ status: "unhealthy", expectedDay: "2026-11-20" });
    expect(
      AlertStatus.evaluate(
        {
          ...enabled,
          lastCompletedDay: "2026-11-20",
          openedChecks: [
            yesterdaysCheck,
            { day: "2026-11-20", startedAt: utc("20T16:00:00") },
          ],
        },
        evening,
      ),
    ).toMatchObject({ status: "healthy", problems: [] });
  });

  test("switching alerts back on after 20:00 UTC stays healthy while today's first check runs", () => {
    const resumed = {
      ...enabled,
      lastCompletedDay: "2026-11-17",
      openedChecks: [],
    };
    const switchedOn = utc("20T20:05:00");
    expect(AlertStatus.evaluate(resumed, morning)).toMatchObject({
      status: "healthy",
      expectedDay: null,
    });
    expect(AlertStatus.evaluate(resumed, switchedOn)).toMatchObject({
      status: "healthy",
      expectedDay: null,
    });
    // The :40 cron opens today's check; it gets the usual time to finish.
    const opened = {
      ...resumed,
      openedChecks: [{ day: "2026-11-20", startedAt: utc("20T20:40:00") }],
    };
    expect(AlertStatus.evaluate(opened, utc("20T21:30:00"))).toMatchObject({
      status: "healthy",
    });
    expect(AlertStatus.evaluate(opened, utc("20T22:41:00"))).toMatchObject({
      status: "unhealthy",
      expectedDay: "2026-11-20",
    });
  });

  test("switching alerts back on after 20:00 UTC following a one-day pause stays healthy", () => {
    // Alerts ran yesterday, were paused before today's check opened, and are
    // switched back on at 20:05 UTC.
    expect(AlertStatus.evaluate(enabled, utc("20T20:05:00"))).toMatchObject({
      status: "healthy",
      expectedDay: "2026-11-19",
    });
  });

  test("a check opened late in its day keeps its 2 hours across the 07:00 UTC rollover", () => {
    const lateCheck = {
      ...enabled,
      lastCompletedDay: "2026-11-17",
      // Opened at 06:40 UTC, so it belongs to the 2026-11-19 ingestion day.
      openedChecks: [{ day: "2026-11-19", startedAt: utc("20T06:40:00") }],
    };
    expect(AlertStatus.evaluate(lateCheck, utc("20T07:05:00"))).toMatchObject({
      status: "healthy",
      expectedDay: null,
    });
    expect(AlertStatus.evaluate(lateCheck, utc("20T08:41:00"))).toMatchObject({
      status: "unhealthy",
      expectedDay: "2026-11-19",
    });
  });

  test("a notification deliverable for too long is unhealthy", () => {
    expect(
      AlertStatus.evaluate(
        { ...enabled, oldestDeliverableAt: new Date(morning.getTime() - HOUR) },
        morning,
      ),
    ).toMatchObject({ status: "healthy" });
    const stale = AlertStatus.evaluate(
      {
        ...enabled,
        oldestDeliverableAt: new Date(
          morning.getTime() - DELIVERY_STALE_AFTER_MS - 1,
        ),
      },
      morning,
    );
    expect(stale).toMatchObject({ status: "unhealthy" });
    expect(stale.status === "unhealthy" && stale.problems).toEqual([
      expect.stringContaining("notification-delivery cron"),
    ]);
  });
});

describe("AlertStatus.evaluate recent notification outcomes", () => {
  test("alerts cancelled for an invalid payload after a completed check are unhealthy", () => {
    // 2026-11-26: the check completed, every intent was cancelled
    // invalid_intent_payload, and nothing was left to send.
    const status = AlertStatus.evaluate(
      withIntents([
        cancelled("invalid_intent_payload", { intents: 3 }),
        cancelled("invalid_intent_payload", { channel: "discord", intents: 2 }),
      ]),
      morning,
    );
    expect(status).toMatchObject({
      status: "unhealthy",
      recentIntents: {
        since: "2026-11-19T04:00:00.000Z",
        created: 5,
        delivered: 0,
        outstanding: 0,
        cancelled: 0,
        failed: [
          { reason: "invalid_intent_payload", channel: "discord", intents: 2 },
          { reason: "invalid_intent_payload", channel: "email", intents: 3 },
        ],
      },
    });
    const problems = problemsOf(status);
    expect(problems).toHaveLength(2);
    expect(problems[1]).toContain("3 email alerts created since");
    expect(problems[1]).toContain("invalid_intent_payload");
    expect(problems[1]).toContain("did not get");
    expect(problems[1]).toContain("re-queue");
  });

  test("intended cancellations stay healthy", () => {
    // One recipient turned an alert off; another got their digest.
    expect(
      AlertStatus.evaluate(
        withIntents(
          [cancelled("channel_no_longer_eligible", { intents: 2 })],
          1,
        ),
        morning,
      ),
    ).toMatchObject({ status: "healthy", problems: [] });
    expect(
      AlertStatus.evaluate(
        withIntents(
          [
            cancelled("alert_channel_disabled"),
            cancelled("search_match_version_changed"),
            cancelled("alert_entitlement_missing"),
            group("delivered", { intents: 4 }),
          ],
          5,
        ),
        morning,
      ),
    ).toMatchObject({
      status: "healthy",
      problems: [],
      recentIntents: { created: 7, delivered: 4, cancelled: 3, failed: [] },
    });
  });

  test("a cancellation with an unrecognized or missing reason is unhealthy", () => {
    const status = AlertStatus.evaluate(
      withIntents([
        cancelled("some_new_reason"),
        cancelled("Provider said a@b.example is invalid"),
        cancelled(null),
        group("delivered"),
      ]),
      morning,
    );
    expect(status).toMatchObject({
      status: "unhealthy",
      recentIntents: {
        failed: [
          {
            reason: "unrecognized_cancel_reason",
            channel: "email",
            intents: 3,
          },
        ],
      },
    });
    const [problem] = problemsOf(status);
    expect(problem).toContain("some_new_reason");
    expect(problem).toContain("notification-intent-outcome.ts");
    // A recorded reason that is not a code token is never echoed.
    expect(problem).not.toContain("a@b.example");
  });

  test("an unrecognized intent status is unhealthy", () => {
    expect(
      AlertStatus.evaluate(withIntents([group("skipped")]), morning),
    ).toMatchObject({
      status: "unhealthy",
      problems: [expect.stringContaining("skipped")],
    });
  });

  test("alerts still retrying after repeated send failures are unhealthy", () => {
    expect(
      AlertStatus.evaluate(withIntents([group("retry")]), morning),
    ).toMatchObject({ status: "healthy" });
    expect(
      AlertStatus.evaluate(
        withIntents([group("retry", { repeatedFailures: true, intents: 2 })]),
        morning,
      ),
    ).toMatchObject({
      status: "unhealthy",
      problems: [expect.stringContaining("2 email alerts")],
      recentIntents: {
        failed: [
          { reason: "repeated_send_failure", channel: "email", intents: 2 },
        ],
      },
    });
  });

  test("nothing delivered or left to send for several recipients is unhealthy", () => {
    const allCancelled = [
      cancelled("channel_no_longer_eligible", { intents: 3 }),
      cancelled("alert_entitlement_missing", { channel: "discord" }),
    ];
    const status = AlertStatus.evaluate(withIntents(allCancelled, 3), morning);
    expect(status).toMatchObject({ status: "unhealthy" });
    expect(problemsOf(status)).toEqual([
      expect.stringContaining("none was delivered"),
    ]);
    expect(problemsOf(status)[0]).toContain("channel_no_longer_eligible 3");
    // Anything still waiting to send, or any delivery, keeps it healthy.
    expect(
      AlertStatus.evaluate(
        withIntents([...allCancelled, group("pending")], 3),
        morning,
      ),
    ).toMatchObject({ status: "healthy" });
    expect(
      AlertStatus.evaluate(
        withIntents([...allCancelled, group("delivered")], 3),
        morning,
      ),
    ).toMatchObject({ status: "healthy" });
    // No intents at all is a quiet day, not a drop.
    expect(AlertStatus.evaluate(withIntents([], 0), morning)).toMatchObject({
      status: "healthy",
    });
  });

  test("paused alerts are still reported, not judged", () => {
    expect(
      AlertStatus.evaluate(
        {
          ...withIntents([cancelled("invalid_intent_payload")]),
          mode: "disabled",
        },
        morning,
      ),
    ).toEqual({ status: "paused", lastCompletedDay: "2026-11-19" });
  });
});

describe("AlertStatus.load", () => {
  let client: Client;
  afterEach(() => client.close());

  async function setup() {
    client = createClient({ url: ":memory:" });
    await client.executeMultiple(`
      create table ingestion_run (
        id text primary key, status text not null, stage text not null,
        released_at integer
      );
      create table search_alert_check (
        id text primary key, day text not null, status text not null,
        started_at integer not null default 0,
        last_progress_at integer not null default 0, completed_at integer
      );
      create table search_notification_intent (
        id text primary key, run_id text, alert_check_id text,
        user_id text not null default 'user-1', channel text not null default 'email',
        status text not null default 'pending', delivery_group_id text,
        claimed_at integer, next_attempt_at integer, created_at integer not null default 0,
        cancelled_at integer, delivered_at integer,
        attempts integer not null default 0, last_error text
      );
      create table search_notification_delivery (
        user_id text not null, channel text not null, delivered_at integer not null
      );
    `);
    return drizzle(client);
  }

  async function check(
    id: string,
    day: string,
    status: string,
    times: { started: Date; progress?: Date; completed?: Date },
  ) {
    await client.execute({
      sql: "insert into search_alert_check (id, day, status, started_at, last_progress_at, completed_at) values (?, ?, ?, ?, ?, ?)",
      args: [
        id,
        day,
        status,
        times.started.getTime(),
        (times.progress ?? times.started).getTime(),
        times.completed?.getTime() ?? null,
      ],
    });
  }

  test("reads the latest completed check, the opened checks and the oldest deliverable intent", async () => {
    const database = await setup();
    await check("a", "2026-11-18", "complete", {
      started: utc("18T16:00:00"),
      completed: utc("18T16:10:00"),
    });
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    await check("c", "2026-11-20", "running", {
      started: utc("20T09:55:00"),
    });
    const due = utc("20T07:00:00");
    // Grouped retries are not held for today's check.
    await client.execute({
      sql: `insert into search_notification_intent (id, alert_check_id, status, delivery_group_id, next_attempt_at, created_at) values
        ('retry-due', 'b', 'retry', 'g1', ?, 0),
        ('retry-later', 'b', 'retry', 'g2', ?, 0)`,
      args: [due.getTime(), morning.getTime() + HOUR],
    });
    expect(
      await AlertStatus.load(database, morning, "enabled", LEASE_MS),
    ).toEqual({
      mode: "enabled",
      lastCompletedDay: "2026-11-19",
      openedChecks: [
        { day: "2026-11-19", startedAt: utc("19T16:00:00") },
        { day: "2026-11-20", startedAt: utc("20T09:55:00") },
      ],
      oldestDeliverableAt: due,
      // Both retries were created at the epoch, outside the lookback.
      recentIntents: {
        since: new Date(morning.getTime() - RECENT_INTENT_LOOKBACK_MS),
        groups: [],
        recipients: 0,
      },
    });
    // Paused alerts read no intents.
    expect(
      await AlertStatus.load(database, morning, "disabled", LEASE_MS),
    ).toMatchObject({
      mode: "disabled",
      oldestDeliverableAt: null,
      recentIntents: null,
    });
  });

  test("counts intents created within the lookback by how they ended", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    const recent = utc("19T16:05:00").getTime();
    const old = morning.getTime() - RECENT_INTENT_LOOKBACK_MS - MINUTE;
    await client.executeMultiple(`
      insert into search_notification_intent (id, alert_check_id, user_id, channel, status, attempts, last_error, created_at) values
        ('bad-1', 'b', 'user-1', 'email', 'cancelled', 1, 'invalid_intent_payload', ${recent}),
        ('bad-2', 'b', 'user-2', 'email', 'cancelled', 1, 'invalid_intent_payload', ${recent}),
        ('sent', 'b', 'user-3', 'discord', 'delivered', 1, null, ${recent}),
        ('flaky', 'b', 'user-3', 'email', 'retry', 1, 'Resend 500', ${recent}),
        ('down', 'b', 'user-4', 'email', 'retry', 3, 'Resend 500', ${recent}),
        ('stale-bad', 'b', 'user-5', 'email', 'cancelled', 1, 'invalid_intent_payload', ${old});
    `);
    const inputs = await AlertStatus.load(
      database,
      morning,
      "enabled",
      LEASE_MS,
    );
    expect(inputs.recentIntents?.recipients).toBe(4);
    expect(
      [...(inputs.recentIntents?.groups ?? [])].sort((a, b) =>
        `${a.status}${a.channel}${String(a.repeatedFailures)}`.localeCompare(
          `${b.status}${b.channel}${String(b.repeatedFailures)}`,
        ),
      ),
    ).toEqual([
      group("cancelled", {
        cancelReason: "invalid_intent_payload",
        intents: 2,
      }),
      group("delivered", { channel: "discord" }),
      // A retry's provider error is not read back.
      group("retry"),
      group("retry", { repeatedFailures: true }),
    ]);
    expect(AlertStatus.evaluate(inputs, morning)).toMatchObject({
      status: "unhealthy",
      recentIntents: {
        created: 5,
        delivered: 1,
        outstanding: 1,
        failed: [
          { reason: "invalid_intent_payload", channel: "email", intents: 2 },
          { reason: "repeated_send_failure", channel: "email", intents: 1 },
        ],
      },
    });
  });

  test("a failure created before the lookback no longer turns the monitor red", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    await client.execute({
      sql: "insert into search_notification_intent (id, alert_check_id, status, last_error, created_at) values ('bad', 'b', 'cancelled', 'invalid_intent_payload', ?)",
      args: [utc("19T16:05:00").getTime()],
    });
    const redUntil = new Date(
      utc("19T16:05:00").getTime() + RECENT_INTENT_LOOKBACK_MS,
    );
    const at = async (now: Date) =>
      AlertStatus.evaluate(
        await AlertStatus.load(database, now, "enabled", LEASE_MS),
        now,
      ).status;
    expect(await at(new Date(redUntil.getTime() - MINUTE))).toBe("unhealthy");
    expect(await at(new Date(redUntil.getTime() + MINUTE))).toBe("healthy");
  });

  test("an intent released by a stalled check is dated from that release, not its creation", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    // Today's check stopped progressing at 10:30; its hold lifted at 11:30.
    await check("c", "2026-11-20", "running", {
      started: utc("20T10:00:00"),
      progress: utc("20T10:30:00"),
    });
    // The recipient got yesterday's digest at 17:30, after this intent.
    await client.executeMultiple(`
      insert into search_notification_intent (id, alert_check_id, status, created_at)
        values ('late', 'b', 'pending', ${utc("19T17:00:00").getTime()});
      insert into search_notification_delivery (user_id, channel, delivered_at)
        values ('user-1', 'email', ${utc("19T17:30:00").getTime()});
    `);
    const now = utc("20T12:00:00");
    const inputs = await AlertStatus.load(database, now, "enabled", LEASE_MS);
    expect(inputs.oldestDeliverableAt).toEqual(utc("20T11:30:00"));
    expect(AlertStatus.evaluate(inputs, now)).toMatchObject({
      status: "healthy",
    });
  });

  test("a later check completing does not reset a stuck retry's clock", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    await check("c", "2026-11-20", "complete", {
      started: utc("20T11:00:00"),
      completed: utc("20T11:30:00"),
    });
    await client.execute({
      sql: "insert into search_notification_intent (id, alert_check_id, status, delivery_group_id, next_attempt_at, created_at) values ('stuck', 'b', 'retry', 'g1', ?, ?)",
      args: [utc("20T06:00:00").getTime(), utc("19T16:10:00").getTime()],
    });
    const now = utc("20T12:00:00");
    const inputs = await AlertStatus.load(database, now, "enabled", LEASE_MS);
    expect(inputs.oldestDeliverableAt).toEqual(utc("20T06:00:00"));
    expect(AlertStatus.evaluate(inputs, now)).toMatchObject({
      status: "unhealthy",
    });
  });

  test("an intent released when its recipient's queued group is cancelled is dated from the cancellation", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    await check("c", "2026-11-20", "complete", {
      started: utc("20T16:00:00"),
      completed: utc("20T16:10:00"),
    });
    // Today's ungrouped intent waited behind the recipient's queued retry
    // group until the recipient edited that search at 20:00.
    await client.executeMultiple(`
      insert into search_notification_intent (id, alert_check_id, status, created_at)
        values ('today', 'c', 'pending', ${utc("20T16:05:00").getTime()});
      insert into search_notification_intent (id, alert_check_id, status, delivery_group_id, next_attempt_at, created_at, cancelled_at, last_error)
        values ('queued', 'b', 'cancelled', 'g1', ${utc("20T22:00:00").getTime()}, ${utc("19T16:05:00").getTime()}, ${utc("20T20:00:00").getTime()}, 'saved_search_settings_changed');
    `);
    const now = utc("20T20:05:00");
    const inputs = await AlertStatus.load(database, now, "enabled", LEASE_MS);
    expect(inputs.oldestDeliverableAt).toEqual(utc("20T20:00:00"));
    expect(AlertStatus.evaluate(inputs, now)).toMatchObject({
      status: "healthy",
    });
  });

  test("another recipient's digest or cancellation does not re-date an intent", async () => {
    const database = await setup();
    await check("b", "2026-11-19", "complete", {
      started: utc("19T16:00:00"),
      completed: utc("19T16:10:00"),
    });
    await client.executeMultiple(`
      insert into search_notification_intent (id, alert_check_id, status, delivery_group_id, created_at)
        values ('mine', 'b', 'pending', 'g1', ${utc("19T17:00:00").getTime()});
      insert into search_notification_intent (id, alert_check_id, user_id, status, created_at, cancelled_at)
        values ('theirs', 'b', 'user-2', 'cancelled', 0, ${utc("20T07:20:00").getTime()});
      insert into search_notification_delivery (user_id, channel, delivered_at)
        values ('user-2', 'email', ${utc("19T17:30:00").getTime()});
    `);
    const inputs = await AlertStatus.load(
      database,
      utc("20T07:30:00"),
      "enabled",
      LEASE_MS,
    );
    expect(inputs.oldestDeliverableAt).toEqual(utc("19T17:00:00"));
  });
});
