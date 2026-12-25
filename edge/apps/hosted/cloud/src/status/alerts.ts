import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { alertDeliveryDueAt } from "./delivery-due.ts";

const hour = 3_600_000;
const day = 24 * hour;
const dayKey = (time: number) => new Date(time).toISOString().slice(0, 10);
const asIso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

const intended = [
  "saved_search_deleted",
  "saved_search_owner_changed",
  "saved_search_settings_changed",
  "search_match_version_changed",
  "alert_channel_disabled",
  "channel_no_longer_eligible",
  "alert_entitlement_missing",
  "alert_entitlement_ended",
];

const operator = ["cancelled_at_search_alert_relaunch", "owning_ingestion_run_abandoned"];

const Failures = Schema.Array(
  Schema.Struct({
    channel: Schema.Literals(["email", "discord"]),
    intents: Schema.Int,
    recipients: Schema.Int,
  }),
);

export const readAlertHealth = (now: number, enabled: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [head] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          lastCompletedDay: Schema.NullOr(Schema.String),
          deferredSearches: Schema.NullOr(Schema.Int),
          transferred: Schema.Boolean,
        }),
      ]),
    )(
      yield* sql`SELECT
      (SELECT max(day) FROM (
        SELECT day FROM alerts.search_alert_check WHERE status='complete'
        UNION ALL
        SELECT day FROM alerts.inbox_check WHERE status='complete'
      ) completed) AS "lastCompletedDay",
      (SELECT deferred_searches FROM alerts.inbox_check WHERE status='complete'
        ORDER BY day DESC LIMIT 1) AS "deferredSearches",
      EXISTS(SELECT 1 FROM alerts.transfer_generation WHERE singleton) AS transferred`,
    );

    const { lastCompletedDay } = head;

    if (!enabled) return { status: "paused", lastCompletedDay };

    const todayStart = Math.floor((now - 7 * hour) / day) * day + 7 * hour;
    const yesterday = dayKey(todayStart - day);
    const today = dayKey(todayStart);
    const since = new Date(todayStart - day);

    const checks = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ day: Schema.String })),
    )(
      yield* sql`SELECT day FROM (
          SELECT day, started_at AS began_at FROM alerts.search_alert_check
          UNION ALL
          SELECT day, last_progress_at AS began_at FROM alerts.inbox_check
        ) checks
        WHERE began_at <= ${new Date(now - 2 * hour)}
        AND (day=${yesterday} OR (day=${today} AND ${now >= todayStart + 13 * hour}))
        ORDER BY day DESC LIMIT 1`,
    );

    const expectedDay = checks[0]?.day ?? null;

    const [recent] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          created: Schema.Int,
          delivered: Schema.Int,
          outstanding: Schema.Int,
          cancelled: Schema.Int,
          dropped: Schema.Int,
          recipients: Schema.Int,
          operatorCancelled: Schema.Int,
        }),
      ]),
    )(
      yield* sql`WITH all_intents AS (
          SELECT channel, user_id, status, attempts, last_error, created_at
          FROM alerts.search_notification_intent
          UNION ALL
          SELECT i.channel, i.user_id,
            coalesce(s.status, 'pending') AS status,
            coalesce(s.attempts, 0) AS attempts,
            s.reason AS last_error,
            i.created_at
          FROM alerts.inbox_intent i
          LEFT JOIN alerts.inbox_state s USING (saved_search_id, publication_sequence, channel)
          WHERE NOT EXISTS (
            SELECT 1 FROM alerts.search_notification_intent l
            WHERE (l.saved_search_id, l.publication_sequence, l.channel) =
                  (i.saved_search_id, i.publication_sequence, i.channel)
          )
        )
        SELECT count(*)::int AS created,
        count(*) FILTER (WHERE status='delivered')::int AS delivered,
        count(*) FILTER (WHERE status IN ('pending','sending','retry'))::int AS outstanding,
        count(*) FILTER (WHERE status='cancelled' AND last_error IN ${sql.in([...intended, ...operator])})::int AS cancelled,
        count(*) FILTER (WHERE status='cancelled' AND last_error IN ${sql.in(operator)})::int AS "operatorCancelled",
        count(DISTINCT user_id) FILTER (WHERE status!='cancelled' OR last_error IS NULL OR last_error NOT IN ${sql.in(operator)})::int AS recipients,
        count(*) FILTER (WHERE status NOT IN ('pending','sending','retry','delivered','cancelled')
          OR (status='cancelled' AND (last_error IS NULL OR last_error NOT IN ${sql.in([...intended, ...operator])})))::int AS dropped
        FROM all_intents WHERE created_at >= ${since}`,
    );

    const failingSends = yield* Schema.decodeUnknownEffect(Failures)(
      yield* sql`WITH all_intents AS (
          SELECT channel, user_id, status, attempts
          FROM alerts.search_notification_intent
          UNION ALL
          SELECT i.channel, i.user_id,
            coalesce(s.status, 'pending') AS status,
            coalesce(s.attempts, 0) AS attempts
          FROM alerts.inbox_intent i
          LEFT JOIN alerts.inbox_state s USING (saved_search_id, publication_sequence, channel)
          WHERE NOT EXISTS (
            SELECT 1 FROM alerts.search_notification_intent l
            WHERE (l.saved_search_id, l.publication_sequence, l.channel) =
                  (i.saved_search_id, i.publication_sequence, i.channel)
          )
        )
        SELECT channel,count(*)::int AS intents,count(DISTINCT user_id)::int AS recipients
        FROM all_intents
        WHERE (status='retry' AND attempts>=3) OR (status='sending' AND attempts>=4)
        GROUP BY channel ORDER BY channel`,
    );

    const oldestDeliverableAt = yield* alertDeliveryDueAt(now, today, todayStart);
    const problems = [];

    if (!head.transferred)
      problems.push("No verified notification transfer generation is installed.");

    if (expectedDay !== null && (lastCompletedDay === null || lastCompletedDay < expectedDay))
      problems.push("The expected daily alert check has not completed.");

    if (oldestDeliverableAt !== null && now - oldestDeliverableAt > 2 * hour)
      problems.push("A deliverable alert has waited for over two hours.");

    if (recent.dropped > 0)
      problems.push("Recent alert intents ended in an unrecognized state or were dropped.");

    if (
      recent.created > recent.operatorCancelled &&
      recent.delivered === 0 &&
      recent.outstanding === 0 &&
      recent.recipients >= 2 &&
      recent.dropped === 0
    )
      problems.push("No recent alert was delivered or remains queued across multiple recipients.");

    if (failingSends.some(({ recipients }) => recipients >= 2))
      problems.push("Repeated sends have failed for multiple recipients on the same channel.");

    return {
      status: problems.length === 0 ? "healthy" : "unhealthy",
      lastCompletedDay,
      expectedDay,
      // Enabled searches the last completed check could not match. One unreadable
      // search does not mean delivery is down, so this never fails the endpoint.
      deferredSearches: head.deferredSearches,
      oldestDeliverableAt: asIso(oldestDeliverableAt),
      recentIntents: {
        since: since.toISOString(),
        created: recent.created,
        delivered: recent.delivered,
        outstanding: recent.outstanding,
        cancelled: recent.cancelled,
        dropped: recent.dropped,
      },
      failingSends,
      problems,
    };
  });
