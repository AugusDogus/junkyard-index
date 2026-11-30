-- Rows produced by verified admission and effect dispatch. All identities are synthetic.
BEGIN;
DELETE FROM auth."user" WHERE id='guest';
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
