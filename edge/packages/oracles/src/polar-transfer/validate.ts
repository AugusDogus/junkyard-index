import { digest } from "../alert-transfer/layout.ts";
import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import {
  Checkout,
  Customer,
  Delivery,
  Generation,
  Hash,
  Product,
  Settlement,
  Subscription,
  rows,
  strict,
  type Image,
} from "./model.ts";

const id = Schema.NonEmptyString;

const core = {
  deliveryId: id,
  digest: Hash,
  occurredAt: id,
  organizationId: id,
  customerId: id,
  externalId: id,
};

export const Event = Schema.Union([
  Schema.Struct({
    ...core,
    type: Schema.Literal("customer.state_changed"),
    productIds: Schema.Array(id),
  }),
  Schema.Struct({
    ...core,
    type: Schema.Literal("subscription.created"),
    subscriptionId: id,
    checkoutId: Schema.NullOr(id),
    productId: id,
  }),
]);

type Event = typeof Event.Type;

export const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Event));

export function utc6(time: string) {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6})0*)?(Z|[+-]\d{2}:\d{2})$/u.exec(time);

  if (!match) throw failed("A signed event timestamp exceeds reviewed precision.");
  const second = Date.parse(String(match[1]) + match[3]);

  if (!Number.isFinite(second)) throw failed("Invalid event timestamp.");

  return new Date(second).toISOString().slice(0, 19) + "." + (match[2] ?? "").padEnd(6, "0") + "Z";
}

const businessKey = (e: Event) =>
  JSON.stringify(
    e.type === "subscription.created"
      ? [e.type, e.subscriptionId]
      : [e.type, e.customerId, utc6(e.occurredAt)],
  );

const productsOf = (e: Event) =>
  e.type === "subscription.created" ? [e.productId] : [...e.productIds].sort();

function tierOf(products: readonly string[], catalog: ReadonlyMap<string, string>) {
  const tiers = products.map((p) => catalog.get(p));

  if (tiers.includes(undefined))
    throw failed("An event references a product outside the fenced catalog.");

  return tiers.includes("full") ? "full" : tiers.length ? "lite" : "free";
}

const effectsFor = (e: Event, tier: string) =>
  e.type === "subscription.created"
    ? ["checkout_completion", "conversion", "subscription_created"]
    : tier === "full"
      ? ["subscription_state_changed"]
      : ["disable_alerts", "subscription_state_changed"];

const semantics = (e: Event) =>
  JSON.stringify([
    businessKey(e),
    e.organizationId,
    e.customerId,
    e.externalId,
    productsOf(e),
    e.type === "subscription.created" ? e.checkoutId : null,
  ]);

export function validateImage(image: Image, previous: Image = []) {
  const generations = rows(image, "polar_admission_generation", Generation);
  const [generation] = generations;

  if (!generation || generations.length !== 1)
    throw failed("Exactly one fenced admission generation is required.");

  const products = new Map(
    rows(image, "polar_admission_product", Product).map((p) => [p.product_id, p.tier]),
  );

  const owners = new Map(
    rows(image, "polar_admission_customer", Customer).map((c) => [c.user_id, c]),
  );

  const subscriptions = new Map(
    rows(image, "polar_admission_subscription", Subscription).map((s) => [s.subscription_id, s]),
  );

  if (utc6(generation.read_end) !== generation.read_end)
    throw failed("The legacy writer horizon lacks UTC microsecond precision.");

  for (const row of rows(image, "polar_admission_checkout", Checkout))
    if (!owners.has(row.user_id)) throw failed("An admitted checkout lacks a known account.");

  for (const owner of owners.values()) {
    if (
      (owner.state_at === null) !== (owner.state_products === null) ||
      (!owner.customer_id && owner.tier !== "free")
    )
      throw failed("Inconsistent admitted customer state.");

    if (owner.state_products !== null) {
      const ids = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(id)))(
        owner.state_products,
      );

      if (
        JSON.stringify([...ids].sort()) !== JSON.stringify(ids) ||
        tierOf(ids, products) !== owner.tier
      )
        throw failed("Customer state products do not match the recorded tier.");
    }
  }

  for (const s of subscriptions.values())
    if (
      !products.has(s.product_id) ||
      (s.user_id !== null && owners.get(s.user_id)?.customer_id !== s.customer_id)
    )
      throw failed("Subscription catalog or owner mapping differs.");

  const deliveries = rows(image, "polar_admission_delivery", Delivery);
  const byId = new Map(deliveries.map((d) => [d.delivery_id, d]));

  const historicalOwners = new Map(
    rows(previous, "polar_admission_customer", Customer).map((c) => [c.user_id, c.customer_id]),
  );

  const first = new Set<string>();
  const effects = new Map<string, string[]>();

  for (const effect of rows(image, "polar_admission_effect", Settlement)) {
    if (
      !byId.has(effect.delivery_id) ||
      (effect.status === "disabled" && effect.kind !== "conversion")
    )
      throw failed("Unsettled, ambiguous, or orphaned external effect.");

    if (effect.evidence_json !== null) {
      if (digest(effect.evidence_json) !== effect.evidence_sha256)
        throw failed("Settlement evidence does not match its stored hash.");
      JSON.parse(effect.evidence_json);
    } else if (byId.get(effect.delivery_id)?.source !== "candidate")
      throw failed("A legacy settlement lacks its source evidence.");
    const kinds = effects.get(effect.delivery_id) ?? [];
    kinds.push(effect.kind);
    effects.set(effect.delivery_id, kinds);
  }

  for (const d of deliveries) {
    const e = decodeEvent(d.event, strict);
    const ids = productsOf(e);

    if (
      e.deliveryId !== d.delivery_id ||
      e.digest !== d.digest ||
      e.organizationId !== generation.organization_id ||
      businessKey(e) !== d.business_key ||
      (owners.get(e.externalId)?.customer_id ?? historicalOwners.get(e.externalId)) !==
        e.customerId ||
      tierOf(ids, products) !== d.tier ||
      ids.length !== d.active_count ||
      utc6(d.received_at) !== d.received_at
    )
      throw failed(
        "Webhook receipt identity, organization, owner, product, or signed event semantics differ.",
      );

    if (e.type === "subscription.created") {
      const sub = subscriptions.get(e.subscriptionId);

      if (
        !sub ||
        sub.customer_id !== e.customerId ||
        sub.user_id !== e.externalId ||
        sub.product_id !== e.productId ||
        (sub.checkout_id !== null && sub.checkout_id !== e.checkoutId)
      )
        throw failed("Verified creation differs from the admitted subscription.");
    }

    if (d.delivery_id === d.canonical_delivery_id) {
      if (first.has(d.business_key))
        throw failed("Multiple canonical receipts claim one business event.");
      first.add(d.business_key);
    } else {
      const canon = byId.get(d.canonical_delivery_id);

      if (
        !canon ||
        canon.canonical_delivery_id !== canon.delivery_id ||
        d.outcome !== "repeated" ||
        semantics(decodeEvent(canon.event, strict)) !== semantics(e)
      )
        throw failed("An aliased delivery has no exact canonical business receipt.");
    }

    const expected = d.outcome === "applied" ? effectsFor(e, d.tier) : [];

    if (JSON.stringify((effects.get(d.delivery_id) ?? []).sort()) !== JSON.stringify(expected))
      throw failed("Verified delivery lacks its exact settled effects.");
  }

  return generation;
}
