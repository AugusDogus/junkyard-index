import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { PolarEvent } from "../src/subscriptions/polar-event.ts";
import type { readSignedPolarEnvelope } from "./polar-redelivery-envelope.ts";
import type { Completion } from "./polar-redelivery-receipt.ts";

type Envelope = Effect.Success<ReturnType<typeof readSignedPolarEnvelope>>;

type Exact = { digest: string; outcome: "applied" | "stale" | "repeated" };

type Candidate = {
  delivery_id: string;
  digest: string;
  products: string[] | null;
  checkout: string | null;
};

const same = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const hold = (reason: string) => ({ decision: "hold" as const, reason });

export const admission = Effect.fnUntraced(function* (
  envelope: Envelope,
  proof: Completion | null,
  expectedGeneration: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const { event } = envelope;

  const [generation] = yield* sql<{
    receipt_digest: string;
    organization_id: string;
    historical: boolean;
  }>`SELECT receipt_digest,organization_id,
    ${event?.occurredAt ?? null}::timestamptz <= read_end AS historical FROM billing.polar_generation WHERE singleton AND environment='production'`;

  if (!generation || generation.receipt_digest !== expectedGeneration)
    return hold("production-generation-mismatch");

  const [exact] =
    yield* sql<Exact>`SELECT digest,outcome FROM billing.polar_delivery WHERE delivery_id=${envelope.deliveryId}`;

  if (exact && exact.digest !== envelope.digest) return hold("delivery-id-collision");

  if (!event)
    return exact || proof
      ? hold("unexpected-ledger-entry")
      : { decision: "ignore" as const, reason: "unhandled-event" };

  if (event.organizationId !== generation.organization_id) return hold("organization-mismatch");

  if (
    proof &&
    (proof.generation !== generation.receipt_digest ||
      proof.organizationId !== event.organizationId)
  )
    return hold("receipt-scope-mismatch");

  const products =
    event.type === "subscription.created" ? [event.productId] : [...event.productIds].sort();

  const tiers = yield* sql<{
    tier: string;
  }>`SELECT tier FROM billing.polar_product WHERE product_id IN (
    SELECT jsonb_array_elements_text(${JSON.stringify(products)}::jsonb))`;

  if (tiers.length !== new Set(products).size) return hold("unknown-product");

  const [owner] = yield* sql<{ older: boolean; simultaneous: boolean; matches: boolean }>`SELECT
    COALESCE(state_at > ${event.occurredAt}::timestamptz,false) AS older,
    COALESCE(state_at = ${event.occurredAt}::timestamptz,false) AS simultaneous,
    state_products IS NOT DISTINCT FROM ${JSON.stringify(products)}::jsonb AS matches
    FROM billing.polar_customer WHERE user_id=${event.externalId} AND customer_id=${event.customerId}`;

  if (!owner) return hold("owner-mismatch");

  if (event.type === "customer.state_changed" && owner.simultaneous && !owner.matches)
    return hold("conflicting-state-clock");

  const subscription = event.type === "subscription.created" ? event : null;

  const [known] = subscription
    ? yield* sql<{ matches: boolean }>`SELECT
    user_id=${event.externalId} AND customer_id=${event.customerId} AND product_id=${subscription.productId} AS matches
    FROM billing.polar_subscription WHERE subscription_id=${subscription.subscriptionId}`
    : [];

  if (known && !known.matches) return hold("subscription-owner-or-product-mismatch");

  const logical = subscription
    ? sql`event->>'subscriptionId'=${subscription.subscriptionId}`
    : sql`(event->>'occurredAt')::timestamptz=${event.occurredAt}::timestamptz`;

  const applied =
    yield* sql<Candidate>`SELECT delivery_id,digest,event->'productIds' AS products,event->>'checkoutId' AS checkout
    FROM billing.polar_delivery WHERE outcome='applied' AND event->>'type'=${event.type}
    AND event->>'organizationId'=${event.organizationId} AND event->>'customerId'=${event.customerId}
    AND event->>'externalId'=${event.externalId} AND ${logical} LIMIT 2`;

  if (applied.length > 1) return hold("multiple-business-receipts");
  const candidate = applied[0];

  if (exact?.outcome === "applied" && candidate?.delivery_id !== envelope.deliveryId)
    return hold("inconsistent-business-receipt");

  if (
    candidate &&
    (subscription
      ? !known || candidate.checkout !== subscription.checkoutId
      : !candidate.products || !same(candidate.products, products))
  )
    return hold("conflicting-business-receipt");

  const effects = expectedEffects(
    event,
    tiers.some((p) => p.tier === "full"),
  );

  if (candidate) {
    const outbox = yield* sql<{
      kind: string;
      disposition: string | null;
      evidence: string | null;
    }>`SELECT e.kind,s.disposition,s.evidence_sha256 AS evidence FROM billing.polar_effect e
      LEFT JOIN billing.polar_settlement s USING(delivery_id,kind)
      WHERE e.delivery_id=${candidate.delivery_id} ORDER BY e.kind COLLATE "C"`;

    if (
      !same(
        outbox.map((r) => r.kind),
        effects,
      )
    )
      return hold("incomplete-candidate-ledger");

    const stored = outbox.some((row) => row.disposition !== null);

    if (stored) {
      for (const [index, row] of outbox.entries()) {
        if (
          !row.evidence ||
          !/^[a-f0-9]{64}$/u.test(row.evidence) ||
          !(
            row.disposition === "confirmed" ||
            (row.kind === "conversion" && row.disposition === "disabled")
          )
        )
          return hold("incomplete-candidate-settlement");
        const claim = proof?.effects[index];

        if (
          proof &&
          (claim?.kind !== row.kind ||
            claim.disposition !== row.disposition ||
            claim.evidenceSha256 !== row.evidence)
        )
          return hold("conflicting-candidate-settlement");
      }

      if (!proof) return { decision: "suppress" as const, reason: "candidate-settled" };
    }

    if (!proof) return hold("candidate-effects-unsettled");
  }

  if (proof) {
    const source = candidate ? "candidate-settled" : "legacy-completed";
    const id = candidate?.delivery_id ?? envelope.deliveryId;
    const digest = candidate?.digest ?? envelope.digest;

    if (
      proof.source !== source ||
      proof.deliveryId !== id ||
      proof.digest !== digest ||
      !same(
        proof.effects.map((e) => e.kind),
        effects,
      )
    )
      return hold("completion-receipt-mismatch");

    return { decision: "suppress" as const, reason: source };
  }

  if (
    exact ||
    known ||
    generation.historical ||
    owner.older ||
    (event.type === "customer.state_changed" && owner.simultaneous)
  )
    return hold("historical-effect-receipt-required");

  if (subscription) {
    const [operation] = yield* sql<{
      state: string;
      checkout_id: string | null;
    }>`SELECT o.state, c.checkout_id FROM billing.billing_operation o LEFT JOIN billing.checkout_origin c USING(user_id) WHERE o.user_id=${event.externalId}`;

    if (
      operation &&
      ["checkout_claimed", "checkout_open"].includes(operation.state) &&
      (!subscription.checkoutId || subscription.checkoutId !== operation.checkout_id)
    )
      return hold("checkout-origin-unconfirmed");
  }

  return { decision: "new" as const, reason: "legacy-atomic-claim-required" };
});

function expectedEffects(event: PolarEvent, full: boolean) {
  if (event.type === "subscription.created")
    return ["checkout_completion", "conversion", "subscription_created"];

  return full ? ["subscription_state_changed"] : ["disable_alerts", "subscription_state_changed"];
}

export const assessRedelivery = (
  wire: Envelope,
  proof: Completion | null,
  expectedGeneration: string,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

        return yield* admission(wire, proof, expectedGeneration);
      }),
    ),
  );
