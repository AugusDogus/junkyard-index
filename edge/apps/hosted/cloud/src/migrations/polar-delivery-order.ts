import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const recordPolarDeliveryOrder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Leave prior rows unnumbered. Reconstructing their acceptance order from physical
  // table order would provide false evidence for rollback.
  yield* sql`CREATE SEQUENCE billing.polar_delivery_sequence`;
  yield* sql`ALTER TABLE billing.polar_delivery
    ADD COLUMN accepted_sequence bigint UNIQUE CHECK (accepted_sequence > 0),
    ADD COLUMN canonical_delivery_id text REFERENCES billing.polar_delivery(delivery_id),
    ADD COLUMN legacy_canonical_delivery_id text,
    ADD CONSTRAINT polar_delivery_provenance CHECK (
      num_nonnulls(canonical_delivery_id,legacy_canonical_delivery_id)<=1 AND
      (legacy_canonical_delivery_id IS NULL OR outcome='repeated') AND
      (canonical_delivery_id IS NULL OR canonical_delivery_id=delivery_id OR outcome='repeated'))`;
  yield* sql`ALTER SEQUENCE billing.polar_delivery_sequence OWNED BY billing.polar_delivery.accepted_sequence`;
  yield* sql`ALTER TABLE billing.polar_delivery ALTER COLUMN accepted_sequence SET DEFAULT nextval('billing.polar_delivery_sequence')`;
  yield* sql`CREATE INDEX polar_subscription_delivery ON billing.polar_delivery ((event->>'subscriptionId'))
    WHERE event->>'type'='subscription.created'`;
  yield* sql`CREATE INDEX polar_checkout_delivery ON billing.polar_delivery ((event->>'checkoutId'))
    WHERE event->>'type'='subscription.created'`;
  yield* sql`CREATE INDEX polar_customer_delivery ON billing.polar_delivery ((event->>'customerId'))
    WHERE event->>'type'='customer.state_changed'`;
});
