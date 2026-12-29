\set ON_ERROR_STOP on
BEGIN;

-- Run only against the disposable migrated PostgreSQL fixture.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM alerts.search_notification_intent) OR EXISTS (SELECT 1 FROM alerts.inbox_intent)
  THEN RAISE EXCEPTION 'Inbox claim tests require empty intent queues'; END IF;
END $$;

CREATE FUNCTION pg_temp.verify(ok boolean, description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Inbox fixture failed: %', description; END IF;
END $$;

CREATE FUNCTION pg_temp.claim(label text, at_time timestamptz, chosen text DEFAULT 'email')
RETURNS text[] LANGUAGE sql VOLATILE AS $$
  SELECT coalesce(array_agg(c.id ORDER BY c.id),ARRAY[]::text[])
  FROM alerts.claim_inbox_group(chosen,md5(label)::uuid,at_time) c
$$;

INSERT INTO auth."user"(id,name,email) VALUES
  ('inbox-a','Fixture A','a@example.invalid'),('inbox-b','Fixture B','b@example.invalid');
INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,discord_alerts_enabled)
VALUES ('inbox-search','inbox-a','Fixture','','{}',true,true),
       ('inbox-other','inbox-b','Other','','{}',true,true);
INSERT INTO alerts.search_alert_check(id,day,status,checked_through,started_at,last_progress_at,completed_at) VALUES
  ('released','2026-11-28','complete','2026-11-28 20:00Z','2026-11-28 19:00Z','2026-11-28 20:00Z','2026-11-28 20:00Z'),
  ('unreleased','2026-11-27','running','2026-11-27 20:00Z','2026-11-27 19:00Z','2026-11-27 20:00Z',NULL);
INSERT INTO alerts.search_notification_intent
  (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload,status)
VALUES
  ('old','released',1,'inbox-search','inbox-a','email',1,1,'{}','pending'),
  ('unfinished','unreleased',3,'inbox-search','inbox-a','email',1,1,'{}','pending'),
  ('terminal','released',4,'inbox-search','inbox-a','email',1,1,'{}','delivered');
INSERT INTO alerts.inbox_check(id,day,status,last_progress_at,checked_through,publication_sequence) VALUES
  ('before','2026-11-29','complete','2026-11-29 20:00Z','2026-11-29 20:00Z',2),
  ('today','2026-11-30','running','2026-11-30 18:00Z','2026-11-30 18:00Z',5);
INSERT INTO alerts.inbox_intent
  (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
VALUES
  ('old-copy','before',1,'inbox-search','inbox-a','email',1,1,'{}'),
  ('delivered-copy','before',4,'inbox-search','inbox-a','email',1,1,'{}'),
  ('older','before',2,'inbox-search','inbox-a','email',1,1,'{}'),
  ('new','today',5,'inbox-search','inbox-a','email',1,1,'{}');

SELECT pg_temp.verify((SELECT count(*)=2 FROM alerts.inbox_intent),'copied intents suppress generated duplicates');
SELECT pg_temp.verify(pg_temp.claim('on boundary','2026-11-30 19:00Z')='{}','fresh running heartbeat at exact 1h holds');
SAVEPOINT stale_check;
SELECT pg_temp.verify(pg_temp.claim('stale','2026-11-30 19:00:00.001Z')=ARRAY['legacy:old','window:older'],
  'stale check releases earlier work, never the still-running owner');
ROLLBACK TO stale_check;
UPDATE alerts.inbox_check SET status='complete' WHERE id='today';

SAVEPOINT cooldown;
INSERT INTO alerts.search_notification_delivery VALUES ('inbox-a','email','2026-11-30 07:00Z');
SELECT pg_temp.verify(pg_temp.claim('imported cooldown','2026-11-30 19:00Z')='{}','imported delivery holds the day');
ROLLBACK TO cooldown;
SAVEPOINT imported_lease;
UPDATE alerts.search_notification_intent SET status='sending',claimed_at='2026-11-30 18:45Z',
  claim_token='imported-token',delivery_group_id='email:digest:imported' WHERE id='old';
SELECT pg_temp.verify(pg_temp.claim('live lease','2026-11-30 19:00Z')='{}','active copied lease blocks the recipient');
SELECT pg_temp.verify(pg_temp.claim('live stale','2026-11-30 19:00:00.001Z')=ARRAY['legacy:old'],
  'stale copied lease retains its frozen group');
SELECT pg_temp.verify((SELECT group_id='email:digest:imported' FROM alerts.inbox_attempt WHERE token=md5('live stale')::uuid),
  'a copied digest retains its original idempotency key');
ROLLBACK TO imported_lease;

SELECT pg_temp.verify(pg_temp.claim('first','2026-11-30 19:00Z')=ARRAY['legacy:old','window:new','window:older'],
  'completed owners form a single digest');
SELECT pg_temp.verify(pg_temp.claim('busy','2026-11-30 19:15Z')='{}','fresh group blocks a competing worker');
-- A copy arrives after the generated member was claimed. The same publication
-- tuple retains its frozen group and lease despite the source-specific ID.
INSERT INTO alerts.search_notification_intent
  (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
VALUES ('later-copy','released',2,'inbox-search','inbox-a','email',1,1,'{}'),
       ('later-match','released',6,'inbox-search','inbox-a','email',1,1,'{}');
SELECT pg_temp.verify(pg_temp.claim('reclaimed','2026-11-30 19:15:00.001Z')=
  ARRAY['legacy:later-copy','legacy:old','window:new'],'stale reclaim excludes new matches and duplicates');
SELECT pg_temp.verify((SELECT count(DISTINCT group_id)=1 FROM alerts.inbox_attempt),'digest identity survives replay');
SELECT pg_temp.verify(alerts.finish_inbox_group(md5('first')::uuid,ARRAY['window:older'],'channel_no_longer_eligible',
  '2026-11-30 19:16Z')=0,'stale cancellation leaves reclaimed group untouched');
SELECT pg_temp.verify(alerts.finish_inbox_group(md5('first')::uuid,ARRAY['window:older'],'delivered',
  '2026-11-30 19:16Z')=0,'stale worker cannot confirm a test-inbox send');
SELECT pg_temp.verify(NOT EXISTS(SELECT 1 FROM alerts.inbox_delivery WHERE user_id='inbox-a' AND channel='email')
  AND NOT EXISTS(SELECT 1 FROM alerts.inbox_attempt_member WHERE confirmed_at IS NOT NULL),
  'stale acknowledgement preserves shadow history and daily allowance');
SELECT pg_temp.verify(alerts.finish_inbox_group(md5('reclaimed')::uuid,ARRAY['legacy:later-copy','legacy:old','window:new'],'retry',
  '2026-11-30 19:16Z')=3,'fenced retry updates the failed subset');
SELECT pg_temp.verify(pg_temp.claim('early retry','2026-11-30 23:15:59.999Z')='{}','second attempt waits four hours');
SELECT pg_temp.verify(pg_temp.claim('retry','2026-11-30 23:16Z')=
  ARRAY['legacy:later-copy','legacy:old','window:new'],'due retry bypasses daily cooldown without adding new work');
SELECT pg_temp.verify(alerts.finish_inbox_group(md5('retry')::uuid,ARRAY['legacy:later-copy','legacy:old','window:new'],'delivered',
  '2026-11-30 23:16Z')=3,'confirmed retry completes all members');
SELECT pg_temp.verify(pg_temp.claim('before day','2026-12-01 06:59:59.999Z')='{}','day is still November 30');
SAVEPOINT first_minute;
INSERT INTO alerts.inbox_check(id,day,status,last_progress_at,checked_through,publication_sequence)
VALUES ('tomorrow','2026-12-01','complete','2026-12-01 07:00Z','2026-12-01 07:00Z',6);
SELECT pg_temp.verify(pg_temp.claim('new morning','2026-12-01 07:00Z')=ARRAY['legacy:later-match'],'day resets at 07:00 UTC');
ROLLBACK TO first_minute;
SELECT pg_temp.verify(pg_temp.claim('before grace','2026-12-01 18:59:59.999Z')='{}','missing check holds until 19:00');
SELECT pg_temp.verify(pg_temp.claim('after grace','2026-12-01 19:00Z')=ARRAY['legacy:later-match'],'missing-check grace boundary');

INSERT INTO alerts.inbox_intent
  (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
VALUES
  ('discord','before',2,'inbox-search','inbox-a','discord',1,1,'{}'),
  ('changed','before',3,'inbox-search','inbox-a','discord',2,1,'{}'),
  ('deleted','before',2,'inbox-deleted','inbox-a','discord',1,1,'{}'),
  ('owner','before',9,'inbox-other','inbox-a','discord',1,1,'{}');
CREATE TEMP TABLE discord_result ON COMMIT DROP AS
  SELECT * FROM alerts.claim_inbox_group('discord',md5('discord')::uuid,'2026-11-30 19:00Z');
SELECT pg_temp.verify((SELECT count(*)=4 AND bool_and(cancellation=CASE id
  WHEN 'window:discord' THEN 'channel_no_longer_eligible'
  WHEN 'window:changed' THEN 'search_match_version_changed'
  WHEN 'window:deleted' THEN 'saved_search_deleted' WHEN 'window:owner' THEN 'saved_search_owner_changed' END)
  AND count(cancellation)=4 FROM discord_result),'recipient, version, deletion and Discord checks');
SELECT pg_temp.verify(alerts.finish_inbox_group(md5('discord')::uuid,ARRAY['window:discord','window:changed','window:deleted','window:owner'],
  'channel_no_longer_eligible','2026-11-30 19:01Z')=4,'fully cancelled group');
SELECT pg_temp.verify(NOT EXISTS (SELECT 1 FROM alerts.inbox_delivery WHERE channel='discord'),'cancelled group has no cooldown');
UPDATE auth."user" SET discord_app_installed=true,discord_id='synthetic' WHERE id='inbox-a';
UPDATE alerts.saved_search SET discord_start_sequence=9 WHERE id='inbox-search';
INSERT INTO alerts.inbox_intent
  (id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,search_match_version,channel_config_version,payload)
VALUES ('floor','before',9,'inbox-search','inbox-a','discord',1,1,'{}'),
       ('next','before',10,'inbox-search','inbox-a','discord',1,1,'{}');
SELECT pg_temp.verify((SELECT count(*)=2 AND count(*) FILTER(WHERE id='window:floor' AND cancellation='channel_no_longer_eligible')=1
  AND count(*) FILTER(WHERE id='window:next' AND cancellation IS NULL)=1
  FROM alerts.claim_inbox_group('discord',md5('new discord')::uuid,'2026-11-30 19:02Z')),
  'connected Discord and strict publication floor');
SELECT pg_temp.verify((SELECT bool_and(status=CASE WHEN id='terminal' THEN 'delivered' ELSE 'pending' END
  AND attempts=0 AND claim_token IS NULL AND delivery_group_id IS NULL) FROM alerts.search_notification_intent),
  'copied intent and group state stays untouched');
SELECT pg_temp.verify(NOT EXISTS(SELECT 1 FROM alerts.search_notification_delivery WHERE user_id='inbox-a'),
  'shadow successes never write to the cutover delivery ledger');
ROLLBACK;
