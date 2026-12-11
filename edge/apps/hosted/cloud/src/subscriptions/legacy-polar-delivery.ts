import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { PolarConflict, type PolarEvent } from "./polar-event.ts";

const hold = (message: string) => new PolarConflict({ message });

// A duplicate Vercel handled before the handoff can arrive with a fresh signature and a new
// delivery ID. The sealed legacy generation supplies the canonical business event and effects.
export const handledOnLegacy = Effect.fnUntraced(function* (event: PolarEvent) {
  const sql = yield* SqlClient.SqlClient;

  const scoped =
    yield* sql`SELECT 1 FROM billing.polar_admission_base b JOIN billing.polar_generation p
    ON p.receipt_digest=b.polar_generation AND p.environment=b.environment AND p.organization_id=b.organization_id
    JOIN billing.operation_generation o ON o.generation=b.billing_generation AND o.auth_generation=b.auth_generation
      AND o.source_backup_sha256=b.source_backup_sha256
    JOIN alerts.transfer_generation a ON a.auth_generation=b.auth_generation
    JOIN billing.polar_legacy_record g ON g.relation='polar_admission_generation' AND g.row_key='1'
      AND g.row_image->>'generation'=b.legacy_generation AND g.row_image->>'environment'=b.environment
      AND g.row_image->>'organization_id'=b.organization_id AND g.row_image->>'mode'='fenced'
    JOIN auth_transfer.baseline u ON u.generation=b.auth_generation
    WHERE b.singleton AND p.singleton AND o.singleton AND a.singleton AND u.singleton
      AND b.environment='production' AND b.organization_id=${event.organizationId}`;

  if (scoped.length !== 1)
    return yield* hold(
      "Import the frozen legacy webhook ledger for the same organization, backup and account generation.",
    );

  const [clock] = yield* sql<{
    utc: string;
  }>`SELECT to_char(${event.occurredAt}::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc`;

  if (!clock) return yield* hold("Unable to normalize the signed Polar event time.");

  const key = JSON.stringify(
    event.type === "subscription.created"
      ? [event.type, event.subscriptionId]
      : [event.type, event.customerId, clock.utc],
  );

  const [exact] = yield* sql<{
    digest: string;
    key: string;
    canonical: string;
  }>`SELECT row_image->>'digest' AS digest,row_image->>'business_key' AS key,
    row_image->>'canonical_delivery_id' AS canonical FROM billing.polar_legacy_record
    WHERE relation='polar_admission_delivery' AND row_key=${event.deliveryId}`;

  if (exact && (exact.digest !== event.digest || exact.key !== key))
    return yield* hold("The signed delivery ID collides with a different legacy event.");

  const [canonical] = yield* sql<{
    id: string;
    outcome: "applied" | "repeated" | "stale";
    tier: string;
    matches: boolean;
  }>`SELECT row_key AS id,row_image->>'outcome' AS outcome,
    row_image->>'tier' AS tier,body->>'externalId'=${event.externalId} AND body->>'customerId'=${event.customerId}
    AND body->>'organizationId'=${event.organizationId} AND body->>'type'=${event.type} AND
    CASE WHEN ${event.type}='subscription.created' THEN body->>'subscriptionId'=${event.type === "subscription.created" ? event.subscriptionId : null}
      AND body->>'productId'=${event.type === "subscription.created" ? event.productId : null}
      AND body->>'checkoutId' IS NOT DISTINCT FROM ${event.type === "subscription.created" ? event.checkoutId : null}::text
    ELSE (body->>'occurredAt')::timestamptz=${event.occurredAt}::timestamptz AND
      ARRAY(SELECT value FROM jsonb_array_elements_text(body->'productIds') ORDER BY value COLLATE "C") =
      ARRAY(SELECT value FROM jsonb_array_elements_text(${JSON.stringify(event.type === "customer.state_changed" ? event.productIds : [])}::jsonb) ORDER BY value COLLATE "C") END AS matches
    FROM billing.polar_legacy_record CROSS JOIN LATERAL (SELECT (row_image->>'event')::jsonb AS body) e
    WHERE relation='polar_admission_delivery' AND row_image->>'business_key'=${key} AND row_key=row_image->>'canonical_delivery_id'`;

  if (!canonical) {
    if (exact) return yield* hold("The legacy delivery has no canonical business receipt.");

    return false;
  }

  if (!canonical.matches || (exact && exact.canonical !== canonical.id))
    return yield* hold(
      "The legacy business receipt differs in customer, checkout or product membership.",
    );

  const effects = yield* sql<{ kind: string; settled: boolean }>`SELECT row_image->>'kind' AS kind,
    (row_image->>'status'='confirmed' OR (row_image->>'kind'='conversion' AND row_image->>'status'='disabled'))
    AND (row_image->>'evidence_sha256') ~ '^[0-9a-f]{64}$' AS settled FROM billing.polar_legacy_record
    WHERE relation='polar_admission_effect' AND row_image->>'delivery_id'=${canonical.id} ORDER BY (row_image->>'kind') COLLATE "C"`;

  const expected =
    canonical.outcome !== "applied"
      ? []
      : event.type === "subscription.created"
        ? ["checkout_completion", "conversion", "subscription_created"]
        : canonical.tier === "full"
          ? ["subscription_state_changed"]
          : ["disable_alerts", "subscription_state_changed"];

  if (
    effects.length !== expected.length ||
    effects.some((e, i) => !e.settled || e.kind !== expected[i])
  )
    return yield* hold("The legacy receipt has incomplete or uncertain effect evidence.");

  if (!exact) {
    yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,legacy_canonical_delivery_id) VALUES (${event.deliveryId},${event.digest},${JSON.stringify(event)}::jsonb,'repeated',${canonical.id})`;
  }

  return true;
});
