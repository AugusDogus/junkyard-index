import { sql } from "drizzle-orm";
import {
  bindPolarCustomer,
  type ReadPolarCustomer,
} from "./polar-customer-link";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import type { PlanTier } from "~/lib/plans";
import {
  AdmissionEvent,
  oneRow,
  polarFence,
  polarTime,
  productIds,
  sameBusiness,
  type PolarEvent,
  type PolarScope,
} from "./polar-admission-event";
import {
  applyPolarLocal,
  PolarAdmissionConflict,
} from "./polar-admission-local";

export type { PolarEvent, PolarScope } from "./polar-admission-event";

type Outcome = "applied" | "stale" | "repeated";
type Admission =
  | { status: Outcome | "duplicate"; effectDeliveryId: string }
  | { status: "inactive" | "fenced" | "conflict" | "pending" };

export async function admitPolarEvent(
  database: LibSQLDatabase,
  scope: PolarScope,
  event: PolarEvent,
  expectedTier: PlanTier,
  readCustomer?: ReadPolarCustomer,
): Promise<Admission> {
  const first = await admitBoundEvent(database, scope, event, expectedTier);
  if (first.status !== "unbound") return first;
  if (!readCustomer) return { status: "conflict" };
  const link = await bindPolarCustomer(
    database,
    scope,
    event.externalId,
    readCustomer,
    event.customerId,
  );
  if (link.status !== "linked") return { status: link.status };
  const admitted = await admitBoundEvent(database, scope, event, expectedTier);
  return admitted.status === "unbound" ? { status: "conflict" } : admitted;
}

async function admitBoundEvent(
  database: LibSQLDatabase,
  scope: PolarScope,
  event: PolarEvent,
  expectedTier: PlanTier,
): Promise<Admission | { status: "unbound" }> {
  const time = polarTime(event.occurredAt);
  if (
    !time ||
    event.organizationId !== scope.organizationId ||
    !AdmissionEvent.safeParse(event).success
  )
    return { status: "conflict" };
  // libSQL opens a write transaction before the first read, serializing admissions and the authority fence.
  try {
    return await database.transaction(async (tx) => {
      const fence = await polarFence(tx, scope);
      if (fence.status !== "active") return fence;
      const products = productIds(event);
      const known = await tx.all<{ tier: PlanTier }>(
        sql`SELECT tier FROM polar_admission_product WHERE product_id IN (SELECT value FROM json_each(${JSON.stringify(products)}))`,
      );
      const tier = known.some((p) => p.tier === "full")
        ? "full"
        : known.length
          ? "lite"
          : "free";
      if (tier !== expectedTier || known.length !== new Set(products).size)
        throw new PolarAdmissionConflict();
      const key = JSON.stringify(
        event.type === "subscription.created"
          ? [event.type, event.subscriptionId]
          : [event.type, event.customerId, time],
      );
      const prior = await oneRow<{
        digest: string;
        canonical_delivery_id: string;
        business_key: string;
      }>(
        tx,
        sql`SELECT digest,canonical_delivery_id,business_key FROM polar_admission_delivery WHERE delivery_id=${event.deliveryId}`,
      );
      if (prior) {
        if (event.digest !== prior.digest || prior.business_key !== key)
          throw new PolarAdmissionConflict();
        return {
          status: "duplicate",
          effectDeliveryId: prior.canonical_delivery_id,
        };
      }
      const first = await oneRow<{ delivery_id: string; event: string }>(
        tx,
        sql`SELECT delivery_id,event FROM polar_admission_delivery WHERE business_key=${key} AND canonical_delivery_id=delivery_id`,
      );
      let outcome: Outcome = "applied";
      if (first) {
        const original = AdmissionEvent.parse(JSON.parse(first.event));
        if (!sameBusiness(original, event)) throw new PolarAdmissionConflict();
        outcome = "repeated";
      } else {
        if (time <= fence.readEnd) throw new PolarAdmissionConflict();
        const customer = await oneRow<{
          tier: PlanTier;
          state_at: string | null;
          state_products: string | null;
        }>(
          tx,
          sql`SELECT tier,state_at,state_products FROM polar_admission_customer WHERE user_id=${event.externalId} AND customer_id=${event.customerId}`,
        );
        if (!customer) return { status: "unbound" };
        if (event.type === "subscription.created") {
          // Census subscriptions have no checkout ID. Their first signed replay
          // reserves the checkout through its canonical receipt.
          if (
            event.checkoutId !== null &&
            (await oneRow<{ occupied: 1 }>(
              tx,
              sql`SELECT 1 AS occupied FROM polar_admission_checkout
                WHERE checkout_id=${event.checkoutId} AND user_id!=${event.externalId}
                UNION ALL
                SELECT 1 AS occupied FROM polar_admission_subscription
                WHERE checkout_id=${event.checkoutId} AND subscription_id!=${event.subscriptionId}
                UNION ALL
                SELECT 1 AS occupied FROM polar_admission_delivery
                WHERE delivery_id=canonical_delivery_id AND outcome='repeated'
                  AND json_extract(event,'$.type')='subscription.created'
                  AND json_extract(event,'$.checkoutId')=${event.checkoutId}
                  AND json_extract(event,'$.subscriptionId')!=${event.subscriptionId}
                LIMIT 1`,
            ))
          )
            throw new PolarAdmissionConflict();
          const sub = await oneRow<{
            user_id: string | null;
            customer_id: string;
            product_id: string;
            checkout_id: string | null;
          }>(
            tx,
            sql`SELECT * FROM polar_admission_subscription WHERE subscription_id=${event.subscriptionId}`,
          );
          if (sub) {
            if (
              sub.user_id !== event.externalId ||
              sub.customer_id !== event.customerId ||
              sub.product_id !== event.productId ||
              (sub.checkout_id !== null && sub.checkout_id !== event.checkoutId)
            )
              throw new PolarAdmissionConflict();
            outcome = "repeated";
          } else {
            if (customer.state_at && customer.state_at > time)
              throw new PolarAdmissionConflict();
            await tx.run(
              sql`INSERT INTO polar_admission_subscription(subscription_id,user_id,customer_id,product_id,checkout_id) VALUES(${event.subscriptionId},${event.externalId},${event.customerId},${event.productId},${event.checkoutId})`,
            );
          }
        } else if (customer.state_at && customer.state_at >= time) {
          if (customer.state_at === time) {
            if (customer.state_products !== JSON.stringify(products))
              throw new PolarAdmissionConflict();
            outcome = "repeated";
          } else {
            if (tier !== "full" && customer.tier === "full")
              throw new PolarAdmissionConflict();
            outcome = "stale";
          }
        } else {
          await tx.run(
            sql`UPDATE polar_admission_customer SET tier=${tier},state_at=${time},state_products=${JSON.stringify(products)} WHERE user_id=${event.externalId}`,
          );
        }
      }
      const canonical = first?.delivery_id ?? event.deliveryId;
      const receivedAt = polarTime(new Date().toISOString());
      await tx.run(sql`INSERT INTO polar_admission_delivery(delivery_id,digest,event,business_key,canonical_delivery_id,outcome,source,tier,active_count,received_at)
        VALUES(${event.deliveryId},${event.digest},${JSON.stringify(event)},${key},${canonical},${outcome},'legacy',${tier},${products.length},${receivedAt})`);
      if (outcome === "applied") {
        await applyPolarLocal(tx, event, tier);
        const kinds =
          event.type === "subscription.created"
            ? ["subscription_created", "conversion"]
            : ["subscription_state_changed"];
        await tx.run(
          sql`INSERT INTO polar_admission_effect(delivery_id,kind,status) SELECT ${canonical}, value, 'pending' FROM json_each(${JSON.stringify(kinds)})`,
        );
      }
      return { status: outcome, effectDeliveryId: canonical };
    });
  } catch (error) {
    if (error instanceof PolarAdmissionConflict) return { status: "conflict" };
    throw error;
  }
}
