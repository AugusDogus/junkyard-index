import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const hour = 3_600_000;
const lease = 15 * 60_000;
const Reading = Schema.Tuple([Schema.Struct({ dueAt: Schema.NullOr(Schema.Int) })]);

export const alertDeliveryDueAt = (now: number, today: string, start: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const clock = new Date(now);
    const leaseExpiredAt = new Date(now - lease);
    const dayStart = new Date(start);
    const grace = new Date(start + 12 * hour);

    const [row] = yield* Schema.decodeUnknownEffect(Reading)(
      yield* sql`WITH today AS (
        SELECT status,last_progress_at,completed_at FROM alerts.search_alert_check WHERE day=${today}
      ), release AS (
        SELECT COALESCE((SELECT CASE WHEN status='running'
          THEN last_progress_at + interval '1 hour' ELSE completed_at END FROM today), ${grace}) AS due
      )
      SELECT (EXTRACT(EPOCH FROM min(GREATEST(
        i.created_at, i.next_attempt_at,
        CASE WHEN i.status='sending' THEN i.claimed_at + interval '15 minutes' END,
        owner.completed_at,
        to_timestamp((parent.source_record->>'released_at')::double precision / 1000),
        CASE WHEN i.delivery_group_id IS NULL THEN release.due END,
        CASE WHEN i.delivery_group_id IS NULL THEN (
          SELECT max(COALESCE(sibling.cancelled_at, sibling.delivered_at))
          FROM alerts.search_notification_intent sibling WHERE sibling.user_id=i.user_id
          AND sibling.channel=i.channel AND sibling.id<>i.id AND sibling.status IN ('cancelled','delivered')
        ) END,
        CASE WHEN i.status='pending' AND sent.delivered_at>=i.created_at THEN ${dayStart} END
      ))) * 1000)::float8 AS "dueAt"
      FROM alerts.search_notification_intent i
      LEFT JOIN alerts.search_alert_check owner ON owner.id=i.alert_check_id
      LEFT JOIN alerts.legacy_ingestion_run parent ON parent.id=i.run_id
      LEFT JOIN alerts.search_notification_delivery sent ON sent.user_id=i.user_id AND sent.channel=i.channel
      CROSS JOIN release
      WHERE i.delivered_at IS NULL AND i.cancelled_at IS NULL
        AND (i.status='pending' OR (i.status='retry' AND i.next_attempt_at<=${clock})
          OR (i.status='sending' AND i.claimed_at<${leaseExpiredAt}))
        AND (owner.status<>'running'
          OR (parent.source_record->>'status'='success' AND parent.source_record->>'stage'='released'))
        AND (i.delivery_group_id IS NOT NULL OR (
          COALESCE((SELECT status<>'running' OR last_progress_at<${new Date(now - hour)} FROM today),${now >= grace.getTime()})
        ))
        AND (i.status<>'pending' OR sent.delivered_at IS NULL OR sent.delivered_at<${dayStart})
        AND NOT EXISTS (
          SELECT FROM alerts.search_notification_intent busy
          WHERE busy.user_id=i.user_id AND busy.channel=i.channel AND busy.status='sending'
            AND busy.claimed_at>=${leaseExpiredAt}
        )
        AND (i.delivery_group_id IS NOT NULL OR NOT EXISTS (
          SELECT FROM alerts.search_notification_intent queued
          WHERE queued.user_id=i.user_id AND queued.channel=i.channel AND queued.delivery_group_id IS NOT NULL
            AND queued.status IN ('pending','retry','sending')
        ))`,
    );

    return row.dueAt;
  });
