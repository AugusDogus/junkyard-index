import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { searchAlertCheck, searchNotificationIntent } from "~/schema";
import { IngestionDay } from "~/server/ingestion/ingestion-day";
import { oldestDeliverableNotificationIntentAt } from "./notification-intent-claim";
import {
  NotificationIntentOutcome,
  REPEATED_SEND_FAILURES,
  type FailingNotificationSends,
  type NotificationIntentFailure,
  type RecentNotificationIntents,
} from "./notification-intent-outcome";
import { SearchAlertSchedule } from "./search-alert-schedule";
import type { SearchAlertsMode } from "./search-alerts-flag";

/**
 * A deliverable notification waiting longer than this means delivery is not
 * running: the notification-delivery cron starts it every 15 minutes.
 */
export const DELIVERY_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Where the monitor's lookback starts: the start of yesterday's ingestion day
 * (07:00 UTC). Delivery sends or cancels an intent within minutes of its check
 * finishing, so one failed check turns the monitor red. Checks run anywhere
 * from about 10:00 to 19:00 UTC, so consecutive checks can be 33 hours apart;
 * the lookback always holds yesterday's and today's, and an ongoing failure
 * stays red from one check to the next. A fixed one clears once its intents
 * are re-queued, or at the second day boundary after they were created.
 */
export function recentIntentsSince(now: Date): Date {
  return new Date(IngestionDay.start(now).getTime() - DAY_MS);
}

/**
 * Failing sends page only across this many recipients on one channel: a
 * recipient who closed their Discord DMs, or whose address Resend rejects,
 * fails every retry with nothing an operator can fix.
 */
const FAILING_SEND_RECIPIENTS = 2;

// A check is expected finished this long after it stops counting as stuck:
// after the missing-check grace (deadline plus staleAfterMs), and after its
// own start plus staleAfterMs.
const CHECK_GRACE_MS = 60 * 60 * 1000;

function previousDay(now: Date): string {
  return IngestionDay.key(new Date(IngestionDay.start(now).getTime() - 1));
}

export type AlertStatusInputs = {
  mode: SearchAlertsMode;
  /** The latest day whose alert check completed, if any. */
  lastCompletedDay: string | null;
  /** Yesterday's and today's alert checks, where they were opened. */
  openedChecks: { day: string; startedAt: Date }[];
  /** When the longest-waiting deliverable notification became due. */
  oldestDeliverableAt: Date | null;
  /** Intents created within the lookback; null while alerts are paused. */
  recentIntents: RecentNotificationIntents | null;
  /** Repeatedly failing sends, whenever created; null while paused. */
  failingSends: FailingNotificationSends | null;
};

/** Counts only: never a recipient, an address or a payload. */
export type RecentIntentCounts = {
  since: string;
  created: number;
  delivered: number;
  /** Pending, sending or retrying. */
  outstanding: number;
  /** Cancelled on purpose: settings, plan, deleted search, relaunch. */
  cancelled: number;
  failed: {
    reason: NotificationIntentFailure;
    channel: string;
    intents: number;
  }[];
};

export type AlertStatus =
  | { status: "paused"; lastCompletedDay: string | null }
  | {
      status: "healthy" | "unhealthy";
      lastCompletedDay: string | null;
      /**
       * Null while no check is expected: none opened yesterday or today,
       * because alerts were paused then or were just switched back on.
       */
      expectedDay: string | null;
      oldestDeliverableAt: string | null;
      recentIntents: RecentIntentCounts | null;
      /**
       * Intents that failed REPEATED_SEND_FAILURES or more sends, by channel.
       * Unhealthy only across several recipients on a channel.
       */
      failingSends: FailingNotificationSends | null;
      problems: string[];
    };

type FailedIntents = {
  reason: NotificationIntentFailure;
  channel: string;
  intents: number;
  /** Unrecognized statuses or reasons that are code tokens. */
  recorded: Set<string>;
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// Bounded to the lookback, so older intents cancelled for the same reason are
// not sent weeks late.
function requeue(failed: FailedIntents, since: Date): string {
  return `then re-queue them (set status = 'pending', attempts = 0 and clear last_error, cancelled_at, claim_token, claimed_at, next_attempt_at and delivery_group_id on intents with channel = '${failed.channel}' and last_error = '${failed.reason}' and created_at >= ${since.getTime()})`;
}

function failureProblem(failed: FailedIntents, since: Date): string {
  const one = failed.intents === 1;
  const alerts = `${plural(failed.intents, `${failed.channel} alert`)} created since ${since.toISOString()}`;
  const were = one ? "was" : "were";
  const recorded = [...failed.recorded].sort().join(", ");
  switch (failed.reason) {
    case "invalid_intent_payload":
      return `${alerts} ${were} cancelled unsent (invalid_intent_payload): the stored payload failed the delivery schema. Those recipients did not get these alerts, and no later check re-creates them. Make src/server/alerts/notification-intent-payload.ts accept what the alert check writes (the Sentry issue alert-intent-invalid-payload names the rejected fields), deploy, ${requeue(failed, since)}.`;
    case "unknown_channel":
      return `${alerts} ${were} cancelled unsent (unknown_channel): delivery does not support the channel the intent was written for. Those recipients did not get these alerts. Fix the code that wrote them, deploy, ${requeue(failed, since)}.`;
    case "unrecognized_cancel_reason":
      return `${alerts} ${were} cancelled unsent with a reason the monitor does not recognize (${recorded === "" ? "none recorded" : recorded}), so they count as dropped. Those recipients did not get these alerts. Find the code that cancelled them: if the cancellation is intended, record its reason in src/server/alerts/notification-intent-outcome.ts; otherwise fix it, deploy, and re-queue those created since ${since.toISOString()}.`;
    case "unrecognized_status":
      return `${alerts} ${one ? "is" : "are"} in a status delivery neither sends nor retries (${recorded === "" ? "not a code token" : recorded}), so they count as dropped. Find the code that wrote that status and fix it, or classify it in src/server/alerts/notification-intent-outcome.ts if it is intended.`;
  }
}

function failingSendProblem(failing: FailingNotificationSends[number]): string {
  const one = failing.intents === 1;
  const provider = failing.channel === "discord" ? "Discord" : "Resend";
  return `${plural(failing.intents, `${failing.channel} alert`)} for ${failing.recipients} recipients ${one ? "has" : "have"} failed ${REPEATED_SEND_FAILURES} or more sends and ${one ? "is" : "are"} still being retried, up to a day apart, or re-claimed after a delivery run died mid-send. Those recipients have not got these alerts, and their later alerts on this channel queue behind them. Read last_error on the retrying intents (status = 'retry') and the vehicleNotificationDeliveryWorkflow runs and logs, then fix the ${provider} send or the delivery run; the intents go out on their next attempt once it works.`;
}

function judgeRecentIntents(recent: RecentNotificationIntents): {
  counts: RecentIntentCounts;
  problems: string[];
} {
  const since = recent.since;
  let created = 0;
  let delivered = 0;
  let outstanding = 0;
  let cancelled = 0;
  let cancelledByOperator = 0;
  const cancelReasons = new Map<string, number>();
  const failures = new Map<string, FailedIntents>();
  for (const group of recent.groups) {
    created += group.intents;
    const outcome = NotificationIntentOutcome.classify(group);
    switch (outcome.kind) {
      case "delivered":
        delivered += group.intents;
        break;
      case "outstanding":
        outstanding += group.intents;
        break;
      case "cancelled":
        cancelled += group.intents;
        if (outcome.by === "operator") {
          cancelledByOperator += group.intents;
          break;
        }
        cancelReasons.set(
          outcome.reason,
          (cancelReasons.get(outcome.reason) ?? 0) + group.intents,
        );
        break;
      case "failed": {
        const channel = NotificationIntentOutcome.channel(group.channel);
        const key = `${outcome.failure} ${channel}`;
        const failed = failures.get(key) ?? {
          reason: outcome.failure,
          channel,
          intents: 0,
          recorded: new Set<string>(),
        };
        failed.intents += group.intents;
        if (outcome.recorded !== null) failed.recorded.add(outcome.recorded);
        failures.set(key, failed);
        break;
      }
    }
  }
  const failed = [...failures.values()].sort(
    (a, b) =>
      a.reason.localeCompare(b.reason) || a.channel.localeCompare(b.channel),
  );
  const problems = failed.map((item) => failureProblem(item, since));

  // Backstop for a drop recorded under an intended reason, such as a policy
  // or entitlement bug cancelling everyone's alerts: nothing delivered and
  // nothing left to send across several recipients. One recipient cancelling
  // their own alerts is ordinary, and an operator's relaunch cancelling every
  // pending intent is deliberate, so those intents are left out.
  const judged = created - cancelledByOperator;
  if (
    problems.length === 0 &&
    judged > 0 &&
    delivered === 0 &&
    outstanding === 0 &&
    recent.recipients >= 2
  ) {
    const breakdown = [...cancelReasons]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, intents]) => `${reason} ${intents}`)
      .join(", ");
    problems.push(
      `${plural(judged, "alert intent")} for ${recent.recipients} recipients were created since ${since.toISOString()}, but none was delivered and none is still waiting to send: every one was cancelled (${breakdown}). Alerts may be dropping under a cancel reason the monitor counts as intended. Check those reasons against recent changes to src/server/alerts/notification-intent-policy.ts, the plan entitlement check and the alert settings code, then re-queue any cancelled by mistake.`,
    );
  }
  return {
    counts: {
      since: since.toISOString(),
      created,
      delivered,
      outstanding,
      cancelled,
      failed: failed.map(({ reason, channel, intents }) => ({
        reason,
        channel,
        intents,
      })),
    },
    problems,
  };
}

export const AlertStatus = {
  async load(
    database: LibSQLDatabase,
    now: Date,
    mode: SearchAlertsMode,
    leaseMs: number,
  ): Promise<AlertStatusInputs> {
    const today = IngestionDay.key(now);
    const yesterday = previousDay(now);
    const since = recentIntentsSince(now);
    const intent = searchNotificationIntent;
    // Both lookback counts range-scan search_notification_intent_created_idx,
    // so each reads about one row per intent created in the lookback. Turso
    // keeps no sqlite_stat1, and without it some SQLite builds answer the
    // distinct count with a full scan of the recipient index, so that one
    // names the index.
    // migration-chain.test.ts checks every plan on the migrated schema.
    const recent = gte(intent.createdAt, since);
    const [
      [check],
      opened,
      oldestDeliverableAt,
      groups,
      recipients,
      failingSends,
    ] = await Promise.all([
      database
        .select({ day: searchAlertCheck.day })
        .from(searchAlertCheck)
        .where(eq(searchAlertCheck.status, "complete"))
        .orderBy(desc(searchAlertCheck.day))
        .limit(1),
      database
        .select({
          day: searchAlertCheck.day,
          startedAt: searchAlertCheck.startedAt,
        })
        .from(searchAlertCheck)
        .where(inArray(searchAlertCheck.day, [yesterday, today]))
        .orderBy(searchAlertCheck.day),
      mode === "enabled"
        ? oldestDeliverableNotificationIntentAt({ database, now, leaseMs })
        : Promise.resolve(null),
      mode === "enabled"
        ? database
            .select({
              status: intent.status,
              channel: intent.channel,
              // A retry's last_error is a provider message: never read it.
              cancelReason: sql<string | null>`case
                  when ${intent.status} = 'cancelled' then ${intent.lastError}
                end`,
              intents: count(),
            })
            .from(intent)
            .where(recent)
            .groupBy(sql`1, 2, 3`)
        : Promise.resolve(null),
      mode === "enabled"
        ? database
            .select({ recipients: countDistinct(intent.userId) })
            .from(
              sql`${intent} indexed by search_notification_intent_created_idx`,
            )
            .where(
              and(
                recent,
                or(
                  ne(intent.status, "cancelled"),
                  isNull(intent.lastError),
                  notInArray(
                    intent.lastError,
                    NotificationIntentOutcome.operatorCancelReasons(),
                  ),
                ),
              ),
            )
        : Promise.resolve(null),
      // Not bounded by creation: an outage that outlasts the lookback keeps
      // its first intents retrying, and every later one queues behind them.
      // Each claim counts an attempt, so a sending intent has failed one
      // fewer. Reads the delivery index's retry and sending rows.
      mode === "enabled"
        ? database
            .select({
              channel: intent.channel,
              intents: count(),
              recipients: countDistinct(intent.userId),
            })
            .from(intent)
            .where(
              and(
                inArray(intent.status, ["retry", "sending"]),
                sql`${intent.attempts} >= ${REPEATED_SEND_FAILURES} + (${intent.status} = 'sending')`,
              ),
            )
            .groupBy(intent.channel)
            .orderBy(intent.channel)
        : Promise.resolve(null),
    ]);
    return {
      mode,
      lastCompletedDay: check?.day ?? null,
      openedChecks: opened,
      oldestDeliverableAt,
      recentIntents:
        groups === null
          ? null
          : { since, groups, recipients: recipients?.[0]?.recipients ?? 0 },
      failingSends,
    };
  },

  /**
   * Alerts are healthy while the latest alert check is no older than expected
   * (yesterday's until today's is overdue, then today's), no deliverable
   * notification has waited too long, no intent created within the lookback
   * ended unsent for a failure (see NotificationIntentOutcome) or, across
   * several recipients, all of them ended unsent, and no channel has sends
   * failing repeatedly for several recipients. Paused alerts (the
   * fail-closed search-alerts-enabled flag) are reported, not judged.
   */
  evaluate(inputs: AlertStatusInputs, now: Date): AlertStatus {
    if (inputs.mode === "disabled") {
      return { status: "paused", lastCompletedDay: inputs.lastCompletedDay };
    }
    const today = IngestionDay.key(now);
    const yesterday = previousDay(now);
    // A check is expected to have completed only once it was opened and has
    // had 2 hours from its own start, across the 07:00 UTC day boundary too;
    // today's is not expected before 20:00 UTC either. No check opens while
    // alerts are paused, so a day without one (paused, just switched back on,
    // or a search-alerts cron that never opened it) expects nothing.
    const hadTime = (check: { startedAt: Date } | undefined) =>
      check !== undefined &&
      now.getTime() - check.startedAt.getTime() >=
        SearchAlertSchedule.staleAfterMs + CHECK_GRACE_MS;
    const pastOverdue =
      now.getTime() >=
      SearchAlertSchedule.missingCheckGraceAt(now).getTime() + CHECK_GRACE_MS;
    const todayExpected =
      pastOverdue &&
      hadTime(inputs.openedChecks.find((check) => check.day === today));
    const yesterdayExpected = hadTime(
      inputs.openedChecks.find((check) => check.day === yesterday),
    );
    const expectedDay = todayExpected
      ? today
      : yesterdayExpected
        ? yesterday
        : null;
    const problems: string[] = [];
    if (
      expectedDay !== null &&
      (inputs.lastCompletedDay === null ||
        inputs.lastCompletedDay < expectedDay)
    ) {
      problems.push(
        `No saved-search alert check has completed for ${expectedDay} (last completed: ${inputs.lastCompletedDay ?? "none"}). Check the search-alerts cron and the searchAlertCheckWorkflow runs.`,
      );
    }
    if (
      inputs.oldestDeliverableAt !== null &&
      now.getTime() - inputs.oldestDeliverableAt.getTime() >
        DELIVERY_STALE_AFTER_MS
    ) {
      problems.push(
        `A deliverable notification has waited since ${inputs.oldestDeliverableAt.toISOString()}. Check the notification-delivery cron, its consumer flag and the vehicleNotificationDeliveryWorkflow runs.`,
      );
    }
    const recent =
      inputs.recentIntents === null
        ? null
        : judgeRecentIntents(inputs.recentIntents);
    problems.push(...(recent?.problems ?? []));
    const failingSends =
      inputs.failingSends?.map((failing) => ({
        ...failing,
        channel: NotificationIntentOutcome.channel(failing.channel),
      })) ?? null;
    for (const failing of failingSends ?? []) {
      if (failing.recipients >= FAILING_SEND_RECIPIENTS) {
        problems.push(failingSendProblem(failing));
      }
    }
    return {
      status: problems.length === 0 ? "healthy" : "unhealthy",
      lastCompletedDay: inputs.lastCompletedDay,
      expectedDay,
      oldestDeliverableAt: inputs.oldestDeliverableAt?.toISOString() ?? null,
      recentIntents: recent?.counts ?? null,
      failingSends,
      problems,
    };
  },
} as const;
