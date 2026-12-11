import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { PolarConflict, type PolarEvent } from "./polar-event.ts";

const conflict = (message: string) => new PolarConflict({ message });

type BusinessReceipt = {
  id: string;
  canonical: string | null;
  legacy: string | null;
  outcome: "applied" | "repeated" | "stale";
  at: string;
  matches: boolean;
};

// The caller holds the per-generation write lock. Compare all prior versions of the
// same business event, including pre-migration rows that have no recorded canonical ID.
export const handledOnCandidate = Effect.fnUntraced(function* (event: PolarEvent) {
  const sql = yield* SqlClient.SqlClient;

  const identity =
    event.type === "subscription.created"
      ? sql`event->>'type'='subscription.created' AND event->>'subscriptionId'=${event.subscriptionId}`
      : sql`event->>'type'='customer.state_changed' AND event->>'customerId'=${event.customerId}
        AND (event->>'occurredAt')::timestamptz=${event.occurredAt}::timestamptz`;

  const membership =
    event.type === "subscription.created"
      ? sql`event->>'productId'=${event.productId} AND event->>'checkoutId' IS NOT DISTINCT FROM ${event.checkoutId}::text`
      : sql`ARRAY(SELECT value FROM jsonb_array_elements_text(event->'productIds') ORDER BY value COLLATE "C") =
        ARRAY(SELECT value FROM jsonb_array_elements_text(${JSON.stringify(event.productIds)}::jsonb) ORDER BY value COLLATE "C")`;

  const receipts =
    yield* sql<BusinessReceipt>`SELECT delivery_id AS id,canonical_delivery_id AS canonical,
    legacy_canonical_delivery_id AS legacy,outcome,
    to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
    event->>'organizationId'=${event.organizationId} AND event->>'externalId'=${event.externalId}
    AND event->>'customerId'=${event.customerId} AND ${membership} AS matches
    FROM billing.polar_delivery WHERE ${identity} ORDER BY received_at,delivery_id COLLATE "C"`;

  const [first, second] = receipts;

  if (!first) return false;

  if (receipts.some((r) => !r.matches || r.legacy !== null))
    return yield* conflict(
      "Candidate business receipts disagree on ownership, checkout, membership or legacy provenance.",
    );

  const proven = new Set(
    receipts.flatMap((r) => (r.canonical ? [r.canonical] : r.outcome !== "repeated" ? [r.id] : [])),
  );

  const [known] = proven;

  if (
    proven.size > 1 ||
    (known && !receipts.some((r) => r.id === known)) ||
    (!known && first.at === second?.at)
  )
    return yield* conflict(
      "Prior candidate receipts have ambiguous canonical identity. Reconcile their acceptance order.",
    );
  const canonical = known ?? first.id;
  yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,canonical_delivery_id)
    VALUES (${event.deliveryId},${event.digest},${JSON.stringify(event)}::jsonb,'repeated',${canonical})`;

  return true;
});

export const verifyCheckoutOwner = Effect.fnUntraced(function* (
  event: Extract<PolarEvent, { type: "subscription.created" }>,
) {
  const sql = yield* SqlClient.SqlClient;

  const legacyMismatch = yield* sql`SELECT 1 FROM billing.polar_legacy_record
    WHERE relation='polar_admission_subscription' AND row_key=${event.subscriptionId} AND (
      row_image->>'user_id' IS DISTINCT FROM ${event.externalId} OR row_image->>'customer_id' IS DISTINCT FROM ${event.customerId}
      OR row_image->>'product_id' IS DISTINCT FROM ${event.productId} OR
      (row_image->>'checkout_id' IS NOT NULL AND row_image->>'checkout_id' IS DISTINCT FROM ${event.checkoutId}::text))`;

  if (legacyMismatch.length)
    return yield* conflict(
      "The transferred subscription has a different owner, product or checkout.",
    );

  if (event.checkoutId === null) return;
  // This low-volume lifecycle shares a lock with checkout association writers, including
  // an insert for an owner who did not have a checkout row when the delivery arrived.
  yield* sql`LOCK TABLE billing.checkout_origin IN SHARE ROW EXCLUSIVE MODE`;

  const conflicts = yield* sql`SELECT 1 FROM billing.checkout_origin
      WHERE checkout_id=${event.checkoutId} AND user_id<>${event.externalId}
    UNION ALL SELECT 1 FROM billing.polar_delivery WHERE event->>'type'='subscription.created'
      AND event->>'checkoutId'=${event.checkoutId} AND event->>'subscriptionId'<>${event.subscriptionId}
    UNION ALL SELECT 1 FROM billing.polar_legacy_record WHERE relation='polar_admission_subscription'
      AND row_image->>'checkout_id'=${event.checkoutId} AND row_key<>${event.subscriptionId}
    UNION ALL SELECT 1 FROM billing.polar_legacy_record WHERE relation='polar_admission_delivery'
      AND (row_image->>'event')::jsonb->>'type'='subscription.created'
      AND (row_image->>'event')::jsonb->>'checkoutId'=${event.checkoutId}
      AND (row_image->>'event')::jsonb->>'subscriptionId'<>${event.subscriptionId} LIMIT 1`;

  if (conflicts.length)
    return yield* conflict(
      "This checkout is already bound to another owner or subscription. Reconcile before replay.",
    );
});
