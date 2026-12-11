import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createAlertInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE alerts.inbox_check (
    id text PRIMARY KEY, day text NOT NULL UNIQUE CHECK (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    status text NOT NULL CHECK (status IN ('running','complete','superseded')),
    last_progress_at timestamptz(3) NOT NULL, checked_through timestamptz(3) NOT NULL,
    publication_sequence bigint NOT NULL CHECK (publication_sequence >= 0), search_cursor text,
    transfer_generation text, snapshot_sha256 text CHECK(snapshot_sha256 ~ '^[a-f0-9]{64}$'),
    deferred_searches integer NOT NULL DEFAULT 0 CHECK(deferred_searches>=0))`;
  yield* sql`CREATE TABLE alerts.inbox_search_window (
    saved_search_id text PRIMARY KEY, match_version integer NOT NULL CHECK (match_version > 0),
    checked_through timestamptz(3) NOT NULL)`;
  yield* sql`CREATE TABLE alerts.inbox_channel_window (
    saved_search_id text NOT NULL, channel text NOT NULL CHECK (channel IN ('email','discord')),
    match_version integer NOT NULL CHECK(match_version>0), config_version integer NOT NULL CHECK(config_version>0),
    checked_through timestamptz(3) NOT NULL, PRIMARY KEY(saved_search_id,channel))`;
  // Keep the observed search ID if the search is deleted before dispatch.
  yield* sql`CREATE TABLE alerts.inbox_intent (
    id text PRIMARY KEY, alert_check_id text NOT NULL REFERENCES alerts.inbox_check(id) ON DELETE CASCADE,
    saved_search_id text NOT NULL, user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    publication_sequence bigint NOT NULL CHECK (publication_sequence >= 0),
    channel text NOT NULL CHECK (channel IN ('email','discord')),
    search_match_version integer NOT NULL CHECK (search_match_version > 0),
    channel_config_version integer NOT NULL CHECK (channel_config_version > 0),
    payload text NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT now(),
    UNIQUE(saved_search_id,publication_sequence,channel))`;
  yield* sql`CREATE FUNCTION alerts.skip_copied_inbox_intent() RETURNS trigger LANGUAGE plpgsql
    SET search_path=pg_catalog AS $fn$ BEGIN
      IF EXISTS(SELECT 1 FROM alerts.search_notification_intent i
          WHERE (i.saved_search_id,i.publication_sequence,i.channel) =
                (NEW.saved_search_id,NEW.publication_sequence,NEW.channel)) THEN
        RETURN NULL;
      END IF;
      RETURN NEW;
    END $fn$`;
  yield* sql`CREATE TRIGGER skip_copied_intent BEFORE INSERT ON alerts.inbox_intent
    FOR EACH ROW EXECUTE FUNCTION alerts.skip_copied_inbox_intent()`;
  yield* sql`CREATE TABLE alerts.inbox_attempt (
    token uuid PRIMARY KEY, user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel IN ('email','discord')), group_id text NOT NULL)`;
  yield* sql`CREATE TABLE alerts.inbox_attempt_member (
    token uuid NOT NULL REFERENCES alerts.inbox_attempt(token) ON DELETE CASCADE,
    id text NOT NULL, saved_search_id text NOT NULL, publication_sequence bigint NOT NULL,
    attempts integer NOT NULL CHECK (attempts > 0), confirmed_at timestamptz(3),
    PRIMARY KEY(token,id))`;
  // Both producers use the same publication identity. Importing a legacy
  // copy after a shadow claim preserves its group, lease and terminal state.
  yield* sql`CREATE TABLE alerts.inbox_state (
    saved_search_id text NOT NULL, publication_sequence bigint NOT NULL,
    channel text NOT NULL CHECK (channel IN ('email','discord')),
    user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    group_id text NOT NULL, status text NOT NULL CHECK (status IN ('sending','retry','delivered','cancelled')),
    attempts integer NOT NULL CHECK (attempts > 0), claim_token uuid REFERENCES alerts.inbox_attempt(token),
    claimed_at timestamptz(3) NOT NULL, next_attempt_at timestamptz(3), reason text,
    PRIMARY KEY(saved_search_id,publication_sequence,channel),
    CHECK ((status='sending')=(claim_token IS NOT NULL)),
    CHECK ((status='retry')=(next_attempt_at IS NOT NULL)))`;
  yield* sql`CREATE TABLE alerts.inbox_delivery (
    user_id text NOT NULL REFERENCES auth."user"(id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel IN ('email','discord')), delivered_at timestamptz(3) NOT NULL,
    PRIMARY KEY(user_id,channel))`;
  yield* sql`CREATE TABLE alerts.inbox_receipt (
    channel text NOT NULL CHECK (channel IN ('email','discord')), delivery_key text NOT NULL,
    message jsonb NOT NULL CHECK (jsonb_typeof(message)='object'), created_at timestamptz(3) NOT NULL DEFAULT now(),
    entitlement_digest text NOT NULL CHECK(entitlement_digest ~ '^[a-f0-9]{64}$'), entitlement_as_of timestamptz(3) NOT NULL,
    PRIMARY KEY(channel,delivery_key))`;
  yield* sql`CREATE VIEW alerts.inbox_queue AS
    WITH inputs AS (
      SELECT 'legacy' AS origin,'legacy:' || i.id AS id,i.user_id,i.channel,i.saved_search_id,
        i.publication_sequence,i.search_match_version,i.channel_config_version,i.payload,i.created_at,
        i.status,i.attempts,i.delivery_group_id,i.claimed_at,i.next_attempt_at,
        (c.status <> 'running' OR (r.source_record->>'status'='success' AND r.source_record->>'stage'='released')) AS finished
      FROM alerts.search_notification_intent i
      LEFT JOIN alerts.search_alert_check c ON c.id=i.alert_check_id
      LEFT JOIN alerts.legacy_ingestion_run r ON r.id=i.run_id
      WHERE i.status IN ('pending','sending','retry') AND i.delivered_at IS NULL AND i.cancelled_at IS NULL
      UNION ALL
      SELECT 'window','window:' || i.id,i.user_id,i.channel,i.saved_search_id,
        i.publication_sequence,i.search_match_version,i.channel_config_version,i.payload,i.created_at,
        'pending',0,NULL,NULL,NULL,c.status <> 'running'
      FROM alerts.inbox_intent i JOIN alerts.inbox_check c ON c.id=i.alert_check_id
      WHERE NOT EXISTS(SELECT 1 FROM alerts.search_notification_intent l
        WHERE (l.saved_search_id,l.publication_sequence,l.channel)=(i.saved_search_id,i.publication_sequence,i.channel))
    )
    SELECT i.origin,i.id,i.user_id,i.channel,i.saved_search_id,i.publication_sequence,i.payload,i.created_at,i.finished,
      coalesce(s.status,i.status) AS status,coalesce(s.attempts,i.attempts) AS attempts,
      coalesce(s.group_id,i.delivery_group_id) AS group_id,coalesce(s.claimed_at,i.claimed_at) AS claimed_at,
      CASE WHEN s.status IS NULL THEN i.next_attempt_at ELSE s.next_attempt_at END AS next_attempt_at,
      CASE WHEN pref.id IS NULL THEN 'saved_search_deleted'
        WHEN i.user_id <> pref.user_id THEN 'saved_search_owner_changed'
        WHEN i.search_match_version <> pref.search_match_version THEN 'search_match_version_changed'
        WHEN i.channel='email' AND NOT (pref.email_alerts_enabled AND pref.email_config_version=i.channel_config_version
          AND i.publication_sequence>pref.email_start_sequence) THEN 'channel_no_longer_eligible'
        WHEN i.channel='discord' AND NOT (pref.discord_alerts_enabled AND pref.discord_config_version=i.channel_config_version
          AND i.publication_sequence>pref.discord_start_sequence AND u.discord_app_installed AND u.discord_id IS NOT NULL)
          THEN 'channel_no_longer_eligible' END AS cancellation
    FROM inputs i LEFT JOIN alerts.inbox_state s USING(saved_search_id,publication_sequence,channel)
    LEFT JOIN alerts.saved_search pref ON pref.id=i.saved_search_id
    LEFT JOIN auth."user" u ON u.id=pref.user_id`;
  yield* sql`CREATE FUNCTION alerts.claim_inbox_group(p_channel text,p_token uuid,p_now timestamptz)
    RETURNS TABLE(origin text,id text,user_id text,channel text,group_id text,payload text,cancellation text,saved_search_id text)
    LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
    DECLARE day_start timestamptz := (date_trunc('day',(p_now AT TIME ZONE 'UTC')-interval '7 hours')
      + interval '7 hours') AT TIME ZONE 'UTC';
    BEGIN
      IF p_channel IS NULL OR p_channel NOT IN ('email','discord') OR p_token IS NULL OR NOT coalesce(isfinite(p_now),false)
      THEN RAISE EXCEPTION 'Invalid inbox claim'; END IF;
      PERFORM pg_advisory_xact_lock(hashtext('alerts.inbox'),hashtext(p_channel));
      RETURN QUERY WITH checks AS MATERIALIZED (
        SELECT c.status,c.last_progress_at FROM alerts.search_alert_check c WHERE c.day=to_char(day_start AT TIME ZONE 'UTC','YYYY-MM-DD')
        UNION ALL SELECT c.status,c.last_progress_at FROM alerts.inbox_check c WHERE c.day=to_char(day_start AT TIME ZONE 'UTC','YYYY-MM-DD')
      ), queue AS MATERIALIZED (SELECT q.* FROM alerts.inbox_queue q WHERE q.channel=p_channel),
      due AS MATERIALIZED (
        SELECT q.* FROM queue q
        WHERE q.finished AND (q.status='pending' OR (q.status='retry' AND q.next_attempt_at<=p_now)
          OR (q.status='sending' AND q.claimed_at<p_now-interval '15 minutes'))
        AND (q.group_id IS NOT NULL OR NOT (
          EXISTS(SELECT 1 FROM checks c WHERE c.status='running' AND c.last_progress_at>=p_now-interval '1 hour')
          OR (p_now<day_start+interval '12 hours' AND NOT EXISTS(SELECT 1 FROM checks))))
        AND (q.status IN ('retry','sending') OR NOT EXISTS(
          SELECT 1 FROM alerts.search_notification_delivery d WHERE d.user_id=q.user_id AND d.channel=p_channel AND d.delivered_at>=day_start
          UNION ALL SELECT 1 FROM alerts.inbox_delivery d WHERE d.user_id=q.user_id AND d.channel=p_channel AND d.delivered_at>=day_start))
        AND NOT EXISTS(SELECT 1 FROM queue busy WHERE busy.user_id=q.user_id
          AND busy.status='sending' AND busy.claimed_at>=p_now-interval '15 minutes')
        AND NOT EXISTS(SELECT 1 FROM alerts.search_notification_intent live WHERE live.user_id=q.user_id AND live.channel=p_channel
          AND live.status='sending' AND live.claimed_at>=p_now-interval '15 minutes')
        AND (q.group_id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM queue queued WHERE queued.user_id=q.user_id
          AND queued.group_id IS NOT NULL AND queued.status IN ('pending','retry','sending')))
      ), first AS MATERIALIZED (
        SELECT d.user_id,d.group_id FROM due d ORDER BY d.created_at,d.id COLLATE "C" LIMIT 1
      ), members AS MATERIALIZED (
        SELECT d.* FROM due d JOIN first f ON f.user_id=d.user_id AND f.group_id IS NOT DISTINCT FROM d.group_id
      ), attempt AS (
        INSERT INTO alerts.inbox_attempt(token,user_id,channel,group_id)
        SELECT p_token,f.user_id,p_channel,coalesce(f.group_id,p_channel||':digest:'||p_token::text) FROM first f
        RETURNING inbox_attempt.token,inbox_attempt.group_id
      ), history AS (
        INSERT INTO alerts.inbox_attempt_member(token,id,saved_search_id,publication_sequence,attempts)
        SELECT a.token,m.id,m.saved_search_id,m.publication_sequence,m.attempts+1 FROM members m CROSS JOIN attempt a
        RETURNING inbox_attempt_member.id,inbox_attempt_member.token,inbox_attempt_member.attempts
      ), claimed AS (
        INSERT INTO alerts.inbox_state AS s(saved_search_id,publication_sequence,channel,user_id,group_id,status,attempts,claim_token,claimed_at)
        SELECT m.saved_search_id,m.publication_sequence,m.channel,m.user_id,a.group_id,'sending',h.attempts,h.token,p_now
        FROM members m JOIN history h ON h.id=m.id JOIN attempt a ON a.token=h.token
        ON CONFLICT ON CONSTRAINT inbox_state_pkey DO UPDATE SET status='sending',group_id=excluded.group_id,
          attempts=excluded.attempts,claim_token=excluded.claim_token,claimed_at=excluded.claimed_at,next_attempt_at=NULL,reason=NULL
        RETURNING s.saved_search_id,s.publication_sequence,s.channel,s.group_id
      )
      SELECT m.origin,m.id,m.user_id,m.channel,c.group_id,m.payload,m.cancellation,m.saved_search_id FROM members m
      JOIN claimed c USING(saved_search_id,publication_sequence,channel) ORDER BY m.id COLLATE "C";
    END $fn$`;
  yield* sql`CREATE FUNCTION alerts.finish_inbox_group(p_token uuid,p_ids text[],p_action text,p_now timestamptz)
    RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
    DECLARE owner_row alerts.inbox_attempt%ROWTYPE; changed integer; delay_hours integer;
    BEGIN
      IF p_token IS NULL OR p_ids IS NULL OR NOT coalesce(isfinite(p_now),false) OR p_action IS NULL OR p_action NOT IN (
        'delivered','retry','invalid_intent_payload','saved_search_deleted','saved_search_owner_changed',
        'search_match_version_changed','channel_no_longer_eligible','alert_entitlement_missing',
        'saved_search_settings_changed','alert_channel_disabled','alert_entitlement_ended')
      THEN RAISE EXCEPTION 'Invalid inbox group outcome'; END IF;
      IF cardinality(p_ids)=0 THEN RETURN 0; END IF;
      SELECT * INTO owner_row FROM alerts.inbox_attempt WHERE token=p_token;
      IF NOT FOUND THEN RETURN 0; END IF;
      PERFORM pg_advisory_xact_lock(hashtext('alerts.inbox'),hashtext(owner_row.channel));
      IF EXISTS(SELECT 1 FROM unnest(p_ids) input(id) WHERE NOT EXISTS(
        SELECT 1 FROM alerts.inbox_attempt_member m WHERE m.token=p_token AND m.id=input.id))
      THEN RAISE EXCEPTION 'Intent outside the inbox claim'; END IF;
      IF p_action='delivered' THEN
        UPDATE alerts.inbox_attempt_member m SET confirmed_at=p_now FROM alerts.inbox_state s
        WHERE m.token=p_token AND m.id=ANY(p_ids) AND m.confirmed_at IS NULL
          AND (s.saved_search_id,s.publication_sequence,s.channel)=(m.saved_search_id,m.publication_sequence,owner_row.channel)
          AND s.claim_token=p_token AND s.status='sending';
        IF FOUND THEN
          INSERT INTO alerts.inbox_delivery AS d(user_id,channel,delivered_at)
          SELECT u.id,owner_row.channel,p_now FROM auth."user" u WHERE u.id=owner_row.user_id
          ON CONFLICT(user_id,channel) DO UPDATE SET delivered_at=greatest(d.delivered_at,excluded.delivered_at);
        END IF;
      ELSIF p_action='retry' THEN
        SELECT least(24,1 << least(5,max(m.attempts))) INTO delay_hours
        FROM alerts.inbox_attempt_member m WHERE m.token=p_token AND m.id=ANY(p_ids);
      END IF;
      UPDATE alerts.inbox_state s SET status=CASE WHEN p_action IN ('delivered','retry') THEN p_action ELSE 'cancelled' END,
        claim_token=NULL,next_attempt_at=CASE WHEN p_action='retry' THEN p_now+make_interval(hours=>delay_hours) END,
        reason=CASE WHEN p_action NOT IN ('delivered','retry') THEN p_action END
      FROM alerts.inbox_attempt_member m WHERE m.token=p_token AND m.id=ANY(p_ids)
        AND (s.saved_search_id,s.publication_sequence,s.channel)=(m.saved_search_id,m.publication_sequence,owner_row.channel)
        AND s.status='sending' AND s.claim_token=p_token;
      GET DIAGNOSTICS changed = ROW_COUNT;
      RETURN changed;
    END $fn$`;
});
