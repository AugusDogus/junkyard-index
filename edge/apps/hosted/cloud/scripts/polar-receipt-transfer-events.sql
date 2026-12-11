-- Rows produced by verified admission and effect dispatch. All identities are synthetic.
BEGIN;
DELETE FROM auth."user" WHERE id='guest';
UPDATE auth.account SET access_token='synthetic-new',updated_at=timestamptz 'epoch'+interval '3071 milliseconds'
  WHERE id='member-link';
DELETE FROM auth.session WHERE id='revoked';
INSERT INTO auth.session(id,expires_at,token,created_at,updated_at,user_id)
  VALUES ('new-session',timestamptz 'epoch'+interval '8123 milliseconds','synthetic-new',
    timestamptz 'epoch'+interval '3111 milliseconds',timestamptz 'epoch'+interval '3111 milliseconds','member');
INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
  VALUES ('fixture','one','Test','Dayton','OH',1);
INSERT INTO inventory.crawl_publication(source,yard,day,started_at,committed_at,digest,accepted,observed)
  VALUES ('fixture','one','2024-01-01',1000,3000,repeat('a',64),1,1);
INSERT INTO alerts.saved_search(id,user_id,name,query,filters,email_alerts_enabled,email_start_sequence)
  VALUES ('member-search','member','Member','ford','{}',true,alerts.current_publication_sequence());
INSERT INTO alerts.search_alert_check(id,day,status,checked_through,search_cursor,started_at,last_progress_at,completed_at)
  VALUES ('member-check','2024-01-01','complete',timestamptz 'epoch'+interval '3001 milliseconds',
    'member-search',timestamptz 'epoch'+interval '3100 milliseconds',
    timestamptz 'epoch'+interval '3213 milliseconds',timestamptz 'epoch'+interval '3213 milliseconds');
INSERT INTO alerts.search_notification_intent(id,alert_check_id,publication_sequence,saved_search_id,user_id,channel,
    search_match_version,channel_config_version,payload,status,delivered_at)
  VALUES ('member-intent','member-check',alerts.current_publication_sequence(),'member-search','member','email',
    1,1,'{"synthetic":true}','delivered',timestamptz 'epoch'+interval '3213 milliseconds');
INSERT INTO alerts.search_notification_delivery(user_id,channel,delivered_at)
  VALUES ('member','email',timestamptz 'epoch'+interval '3213 milliseconds');
DELETE FROM billing.billing_operation WHERE user_id='member';
UPDATE billing.polar_customer SET state_at='2024-01-01 00:00:03.123456+00',state_products='["2","3"]'
WHERE user_id='member';
INSERT INTO billing.polar_subscription(subscription_id,user_id,customer_id,product_id) VALUES('new','member','customer','3');
WITH deliveries(id,kind,occurred,received,detail,outcome) AS (VALUES
  ('alias','customer.state_changed','2024-01-01T00:00:00.100001Z','00:00:02.100001','{"productIds":["2"]}'::jsonb,'repeated'),
  ('create','subscription.created','2024-01-01T00:00:03.123455Z','00:00:03.500001','{"productId":"3","checkoutId":"new-checkout","subscriptionId":"new"}','applied'),
  ('snapshot','customer.state_changed','2024-01-01T01:00:03.123456+01:00','00:00:03.500001','{"productIds":["3","2"]}','applied'),
  ('snapshot-alias','customer.state_changed','2024-01-01T00:00:03.123456Z','00:00:03.500003','{"productIds":["2","3"]}','repeated'))
INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,received_at,canonical_delivery_id,legacy_canonical_delivery_id)
SELECT id,repeat('c',64), jsonb_build_object('deliveryId',id,'digest',repeat('c',64),'occurredAt',occurred,
  'organizationId','fixture','customerId','customer','externalId','member','type',kind) || detail,
  outcome,('2024-01-01 ' || received || '+00')::timestamptz,
  CASE WHEN id='alias' THEN NULL WHEN id='snapshot-alias' THEN 'snapshot' ELSE id END,
  CASE WHEN id='alias' THEN 'legacy' END FROM deliveries
ORDER BY CASE id WHEN 'alias' THEN 1 WHEN 'create' THEN 2 WHEN 'snapshot' THEN 3 ELSE 4 END;
INSERT INTO billing.polar_effect VALUES ('snapshot','subscription_state_changed'),('create','conversion'),
  ('create','subscription_created'),('create','checkout_completion');
COMMIT;
