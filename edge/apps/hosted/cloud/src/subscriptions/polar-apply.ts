import { handledOnCandidate, verifyCheckoutOwner } from "./polar-canonical.ts";
import { handledOnLegacy } from "./legacy-polar-delivery.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

import { PolarConflict, type PolarEvent } from "./polar-event.ts";
import { applyFencedBillingChanges } from "./polar-fenced-effects.ts";
import { requireCandidateWriter } from "./polar-writer.ts";

const conflict = (message: string) => new PolarConflict({ message });

type Outcome = "applied" | "stale" | "repeated";

type Tier = "full" | "lite" | "free";

type ClockPosition = "before" | "during" | "after";

const project = Effect.fnUntraced(function* (
  event: PolarEvent,
  environment: "sandbox" | "production",
) {
  const sql = yield* SqlClient.SqlClient;

  if (environment === "production") yield* requireCandidateWriter(event.organizationId);

  // The generation is also the ordering lock. Candidate billing is low-volume and a
  // single lock covers duplicate IDs that claim different customers or subscriptions.
  const [generation] = yield* sql<{ period: ClockPosition }>`SELECT CASE
    WHEN ${event.occurredAt}::timestamptz < read_start THEN 'before'
    WHEN ${event.occurredAt}::timestamptz <= read_end THEN 'during' ELSE 'after' END AS period
    FROM billing.polar_generation WHERE singleton AND environment=${environment}
    AND organization_id=${event.organizationId} FOR UPDATE`;

  if (!generation) return yield* conflict("No matching fenced Polar organization and environment.");

  const [prior] = yield* sql<{
    digest: string;
  }>`SELECT digest FROM billing.polar_delivery WHERE delivery_id=${event.deliveryId}`;

  if (prior) {
    if (prior.digest !== event.digest)
      return yield* conflict("The same signed delivery ID has a different body.");

    return "duplicate" as const;
  }

  if (environment === "production" && (yield* handledOnLegacy(event))) return "repeated" as const;

  if (yield* handledOnCandidate(event)) return "repeated" as const;

  const [customer] = yield* sql<{
    tier: Tier;
    same_time: boolean;
    older: boolean;
    matches: boolean;
  }>`SELECT tier,
    COALESCE(state_at = ${event.occurredAt}::timestamptz,false) AS same_time,
    COALESCE(state_at > ${event.occurredAt}::timestamptz,false) AS older,
    state_products IS NOT DISTINCT FROM ${event.type === "customer.state_changed" ? JSON.stringify([...event.productIds].sort()) : null}::jsonb AS matches
    FROM billing.polar_customer WHERE user_id=${event.externalId} AND customer_id=${event.customerId} FOR UPDATE`;

  if (!customer)
    return yield* conflict(
      "Reconcile the exact Polar customer and Better Auth external ID before replay.",
    );

  if (environment === "production" && generation.period !== "after")
    return yield* conflict(
      "Legacy webhook completion requires an independent source receipt for events before or during the fenced reads.",
    );

  if (generation.period === "during")
    return yield* conflict(
      "Event overlaps source reconciliation. Reconcile both writers and capture a stable baseline.",
    );

  const products =
    event.type === "customer.state_changed" ? [...event.productIds].sort() : [event.productId];

  const tiers = yield* sql<{
    tier: Tier;
  }>`SELECT tier FROM billing.polar_product WHERE product_id IN
    (SELECT jsonb_array_elements_text(${JSON.stringify(products)}::jsonb))`;

  if (tiers.length !== new Set(products).size)
    return yield* conflict(
      "Unrecognized Polar product. Reconcile the catalog before applying billing changes.",
    );

  const tier: Tier = tiers.some((row) => row.tier === "full")
    ? "full"
    : tiers.length
      ? "lite"
      : "free";

  let outcome: Outcome = "applied";

  if (event.type === "subscription.created") {
    yield* verifyCheckoutOwner(event);

    const [subscription] = yield* sql<{
      matches: boolean;
      from_baseline: boolean;
    }>`SELECT baseline_status IS NOT NULL AS from_baseline,
      user_id=${event.externalId} AND customer_id=${event.customerId} AND product_id=${event.productId} AS matches
      FROM billing.polar_subscription WHERE subscription_id=${event.subscriptionId}`;

    if (subscription && (!subscription.matches || !subscription.from_baseline))
      return yield* conflict(
        "Subscription ownership differs or a non-baseline subscription has no canonical receipt.",
      );

    if (subscription) outcome = "repeated";
    else if (generation.period === "before" || customer.older)
      return yield* conflict(
        "A delayed subscription creation lacks a matching receipt. Reconcile the checkout before replay.",
      );
    else
      yield* sql`INSERT INTO billing.polar_subscription VALUES (${event.subscriptionId},${event.externalId},${event.customerId},${event.productId})`;
  } else if (generation.period === "before") outcome = "stale";
  else if (customer.same_time) {
    if (!customer.matches)
      return yield* conflict("Conflicting customer snapshots share one signed timestamp.");
    outcome = "repeated";
  } else if (customer.older) {
    if (tier !== "full" && customer.tier === "full")
      return yield* conflict(
        "A missed downgrade could affect later alert preferences. Reconcile before replay.",
      );
    outcome = "stale";
  } else
    yield* sql`UPDATE billing.polar_customer SET tier=${tier},state_at=${event.occurredAt}::timestamptz,
      state_products=${JSON.stringify(products)}::jsonb WHERE user_id=${event.externalId}`;

  yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,canonical_delivery_id)
    VALUES(${event.deliveryId},${event.digest},${JSON.stringify(event)}::jsonb,${outcome},${event.deliveryId})`;

  if (outcome !== "applied") return outcome;

  const kinds =
    event.type === "subscription.created"
      ? ["checkout_completion", "subscription_created", "conversion"]
      : tier === "full"
        ? ["subscription_state_changed"]
        : ["subscription_state_changed", "disable_alerts"];

  yield* sql`INSERT INTO billing.polar_effect(delivery_id,kind)
    SELECT ${event.deliveryId},kind FROM jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb) AS effects(kind)`;

  if (environment === "sandbox") return outcome;

  yield* applyFencedBillingChanges(event, tier);

  return outcome;
});

// No caller-selected environment on the Worker entry point.
export const applyPolarEvent = (event: PolarEvent) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(project(event, "sandbox")));

export const replayFencedPolarEvent = (event: PolarEvent) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(project(event, "production")));

const applyLive = Effect.fnUntraced(function* (event: PolarEvent) {
  const sql = yield* SqlClient.SqlClient;

  const [prior] = yield* sql<{
    digest: string;
  }>`SELECT digest FROM billing.polar_delivery WHERE delivery_id=${event.deliveryId}`;

  if (prior) {
    if (prior.digest !== event.digest)
      return yield* conflict("The same signed delivery ID has a different body.");

    return "duplicate" as const;
  }

  // Record delayed Polar deliveries, but only the current provider owns alert access.
  const [user] = yield* sql<{ stripe: boolean }>`SELECT EXISTS (
    SELECT 1 FROM billing.stripe_customer WHERE user_id=u.id
  ) AS stripe FROM auth."user" u WHERE u.id=${event.externalId}`;

  if (!user) {
    yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,canonical_delivery_id)
      VALUES(${event.deliveryId},${event.digest},${JSON.stringify(event)}::jsonb,'stale',${event.deliveryId})`;

    return "stale" as const;
  }

  const products =
    event.type === "customer.state_changed" ? [...event.productIds].sort() : [event.productId];

  const tiers = yield* sql<{
    tier: Tier;
  }>`SELECT tier FROM billing.polar_product WHERE product_id IN
    (SELECT jsonb_array_elements_text(${JSON.stringify(products)}::jsonb))`;

  if (tiers.length !== new Set(products).size)
    return yield* conflict(
      "Unrecognized Polar product. Reconcile the catalog before applying billing changes.",
    );

  const tier: Tier = tiers.some((row) => row.tier === "full")
    ? "full"
    : tiers.length
      ? "lite"
      : "free";

  let outcome: Outcome = "applied";

  if (event.type === "subscription.created") {
    yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier,state_at,state_products)
      VALUES(${event.externalId},${event.customerId},${tier},${event.occurredAt}::timestamptz,${JSON.stringify(products)}::jsonb)
      ON CONFLICT(user_id) DO UPDATE SET
        customer_id=EXCLUDED.customer_id,
        tier=CASE WHEN billing.polar_customer.state_at IS NULL OR billing.polar_customer.state_at <= EXCLUDED.state_at THEN EXCLUDED.tier ELSE billing.polar_customer.tier END,
        state_at=CASE WHEN billing.polar_customer.state_at IS NULL OR billing.polar_customer.state_at <= EXCLUDED.state_at THEN EXCLUDED.state_at ELSE billing.polar_customer.state_at END,
        state_products=CASE WHEN billing.polar_customer.state_at IS NULL OR billing.polar_customer.state_at <= EXCLUDED.state_at THEN EXCLUDED.state_products ELSE billing.polar_customer.state_products END`;

    yield* sql`INSERT INTO billing.polar_subscription(subscription_id,user_id,customer_id,product_id)
      VALUES(${event.subscriptionId},${event.externalId},${event.customerId},${event.productId})
      ON CONFLICT(subscription_id) DO NOTHING`;

    yield* sql`UPDATE billing.billing_operation
      SET state=CASE WHEN state='checkout_claimed' THEN 'checkout_completed_claimed' ELSE 'checkout_completed' END
      WHERE user_id=${event.externalId} AND state IN ('checkout_claimed','checkout_open')`;
  } else {
    const [existing] = yield* sql<{
      older: boolean;
      same_time: boolean;
    }>`SELECT
      COALESCE(state_at > ${event.occurredAt}::timestamptz,false) AS older,
      COALESCE(state_at = ${event.occurredAt}::timestamptz,false) AS same_time
      FROM billing.polar_customer WHERE user_id=${event.externalId} FOR UPDATE`;

    if (existing?.older) {
      outcome = "stale";
    } else if (existing?.same_time) {
      outcome = "repeated";
    } else {
      yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier,state_at,state_products)
        VALUES(${event.externalId},${event.customerId},${tier},${event.occurredAt}::timestamptz,${JSON.stringify(products)}::jsonb)
        ON CONFLICT(user_id) DO UPDATE SET
          customer_id=EXCLUDED.customer_id,
          tier=EXCLUDED.tier,
          state_at=EXCLUDED.state_at,
          state_products=EXCLUDED.state_products`;

      if (tier !== "full" && !user.stripe) {
        yield* sql`UPDATE alerts.saved_search
          SET email_alerts_enabled=false,discord_alerts_enabled=false,
            email_alerts_paused_for_billing=false,discord_alerts_paused_for_billing=false,
            email_config_version=email_config_version+1,discord_config_version=discord_config_version+1,
            updated_at=clock_timestamp()
          WHERE user_id=${event.externalId} AND (email_alerts_enabled OR discord_alerts_enabled
            OR email_alerts_paused_for_billing OR discord_alerts_paused_for_billing)`;
        yield* sql`UPDATE alerts.search_notification_intent
          SET status='cancelled',cancelled_at=clock_timestamp(),
            claim_token=NULL,last_error='alert_entitlement_ended'
          WHERE user_id=${event.externalId} AND delivered_at IS NULL AND cancelled_at IS NULL`;
      }
    }
  }

  yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,canonical_delivery_id)
    VALUES(${event.deliveryId},${event.digest},${JSON.stringify(event)}::jsonb,${outcome},${event.deliveryId})`;

  if (outcome === "applied") {
    const kinds =
      event.type === "subscription.created"
        ? ["checkout_completion", "subscription_created", "conversion"]
        : tier === "full" || user.stripe
          ? ["subscription_state_changed"]
          : ["subscription_state_changed", "disable_alerts"];

    yield* sql`INSERT INTO billing.polar_effect(delivery_id,kind)
      SELECT ${event.deliveryId},kind FROM jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb) AS effects(kind)`;
  }

  return outcome;
});

export const applyLivePolarEvent = (event: PolarEvent) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(applyLive(event)));
