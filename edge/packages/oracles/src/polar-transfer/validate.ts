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

export type Event = typeof Event.Type;

export const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Event));

export function utc6(time: string) {
  const parts =
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6})0*)?(?:Z|[+-]\d\d:\d\d)$/u.exec(
      time,
    );

  const epoch = Date.parse(time);

  if (!parts || !Number.isFinite(epoch))
    throw failed("Invalid signed event time or unsupported precision.");
  const date = new Date(parts[1] + "T00:00:00Z");

  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== parts[1])
    throw failed("The signed event time names an invalid calendar day.");
  const clock = new Date(epoch).toISOString();

  if (clock.length !== 24)
    throw failed("UTC conversion exceeds the supported four-digit calendar.");

  return clock.slice(0, 19) + "." + (parts[2] ?? "").padEnd(6, "0") + "Z";
}

export const businessKey = (e: Event) =>
  JSON.stringify(
    e.type === "subscription.created"
      ? [e.type, e.subscriptionId]
      : [e.type, e.customerId, utc6(e.occurredAt)],
  );

export const productsOf = (e: Event) =>
  e.type === "subscription.created" ? [e.productId] : [...e.productIds].sort();

export function tierOf(
  products: readonly string[],
  catalog: ReadonlyMap<string, string>,
): typeof Customer.Type.tier {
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

export const semantics = (e: Event) =>
  JSON.stringify([
    businessKey(e),
    e.organizationId,
    e.customerId,
    e.externalId,
    productsOf(e),
    e.type === "subscription.created" ? e.checkoutId : null,
  ]);

const decodeLocal = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Tuple([Hash, Schema.Literal("checkout_completion"), Schema.Literals([0, 1])]),
      Schema.Tuple([Hash, Schema.Literal("disable_alerts"), Schema.Natural, Schema.Natural]),
    ]),
  ),
);

const knownMime = Schema.NullOr(Schema.Literals(["image/gif", "application/json"]));

const providerId = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/u)),
);

const decodeExternal = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal("polar-effect/v1"),
      Schema.Tuple([id, Hash, id]),
      Schema.Literals(["confirmed", "disabled"]),
      Schema.Union([
        Schema.Tuple([Schema.Literal("conversion configuration absent")]),
        Schema.Tuple([Schema.Int, providerId, knownMime, Schema.NullOr(Hash)]),
      ]),
    ]),
  ),
);

function settlementMatches(effect: typeof Settlement.Type, delivery: typeof Delivery.Type) {
  const evidence = effect.evidence_json;

  if (evidence === null) return delivery.source === "candidate";

  if (Buffer.byteLength(evidence) > 16384 || digest(evidence) !== effect.evidence_sha256)
    return false;

  if (effect.kind === "checkout_completion" || effect.kind === "disable_alerts") {
    const [body, kind] = decodeLocal(evidence);

    return body === delivery.digest && kind === effect.kind && effect.status === "confirmed";
  }

  const [, [kind, business], status, facts] = decodeExternal(evidence);

  if (
    kind !== effect.kind ||
    business !== digest(delivery.business_key) ||
    status !== effect.status
  )
    return false;

  if (status === "disabled") return kind === "conversion" && facts.length === 1;

  if (facts.length !== 4) return false;
  const [code, , mime, body] = facts;

  return kind === "conversion"
    ? code === 204 || (code === 200 && mime === "image/gif" && body !== null)
    : code === 200 && mime === "application/json" && body !== null;
}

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
      (owner.state_at !== null &&
        (utc6(owner.state_at) !== owner.state_at || owner.customer_id === null)) ||
      (owner.customer_id === null && owner.tier !== "free")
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

  const historicalOwners = new Map(
    rows(previous, "polar_admission_customer", Customer).map((c) => [c.user_id, c.customer_id]),
  );

  // A seeded subscription can have no checkout ID yet. Its first signed creation
  // still reserves that checkout against other subscription IDs on both stacks.
  const checkoutSubscriptions = new Map<string, string>();

  for (const s of subscriptions.values()) {
    if (s.checkout_id !== null) {
      if (checkoutSubscriptions.has(s.checkout_id))
        throw failed("Two subscriptions share a checkout.");
      checkoutSubscriptions.set(s.checkout_id, s.subscription_id);
    }

    if (
      !products.has(s.product_id) ||
      (s.user_id !== null &&
        (owners.has(s.user_id)
          ? owners.get(s.user_id)?.customer_id
          : historicalOwners.get(s.user_id)) !== s.customer_id)
    )
      throw failed("Subscription catalog or owner mapping differs.");
  }

  const deliveries = rows(image, "polar_admission_delivery", Delivery);
  const byId = new Map(deliveries.map((d) => [d.delivery_id, d]));

  const first = new Set<string>();
  const effects = new Map<string, string[]>();

  for (const effect of rows(image, "polar_admission_effect", Settlement)) {
    const delivery = byId.get(effect.delivery_id);

    if (
      !delivery ||
      (effect.status === "disabled" && effect.kind !== "conversion") ||
      !settlementMatches(effect, delivery)
    )
      throw failed(
        "A webhook settlement lacks exact effect evidence for its delivery, business identity and disposition.",
      );
    const kinds = effects.get(effect.delivery_id) ?? [];
    kinds.push(effect.kind);
    effects.set(effect.delivery_id, kinds);
  }

  for (const d of deliveries) {
    const e = decodeEvent(d.event, strict);
    const ids = productsOf(e);
    const eventTime = utc6(e.occurredAt);

    if (
      e.deliveryId !== d.delivery_id ||
      e.digest !== d.digest ||
      e.organizationId !== generation.organization_id ||
      businessKey(e) !== d.business_key ||
      (owners.has(e.externalId)
        ? owners.get(e.externalId)?.customer_id
        : historicalOwners.get(e.externalId)) !== e.customerId ||
      tierOf(ids, products) !== d.tier ||
      ids.length !== d.active_count ||
      utc6(d.received_at) !== d.received_at
    )
      throw failed(
        "Webhook receipt identity, organization, owner, product, or signed event semantics differ.",
      );

    const owner = owners.get(e.externalId);

    if (
      e.type === "customer.state_changed" &&
      owner &&
      d.delivery_id === d.canonical_delivery_id &&
      (owner.state_at === null ||
        owner.state_at < eventTime ||
        (owner.state_at === eventTime &&
          (d.outcome === "stale" || owner.state_products !== JSON.stringify(ids))))
    )
      throw failed("The delivery outcome contradicts the admitted customer event clock.");

    if (e.type === "subscription.created") {
      const sub = subscriptions.get(e.subscriptionId);

      if (e.checkoutId !== null) {
        const claimed = checkoutSubscriptions.get(e.checkoutId);

        if (claimed !== undefined && claimed !== e.subscriptionId)
          throw failed("The signed checkout was admitted for two distinct subscriptions.");
        checkoutSubscriptions.set(e.checkoutId, e.subscriptionId);
      }

      if (
        d.outcome === "stale" ||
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
