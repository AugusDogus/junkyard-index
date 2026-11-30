import { Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import {
  Customer,
  Delivery,
  Product,
  Subscription,
  Outcome,
  Hash,
  recordOf,
  rows,
  type Image,
  type RecordImage,
  strict,
} from "./model.ts";
import {
  Event,
  businessKey,
  decodeEvent,
  productsOf,
  semantics,
  tierOf,
  utc6,
} from "./validate.ts";

const id = Schema.NonEmptyString;

export const CandidateDelivery = Schema.Struct({
  delivery_id: id,
  digest: Hash,
  event: Event,
  outcome: Outcome,
  received_at: id,
  canonical_delivery_id: Schema.NullOr(id),
  legacy_canonical_delivery_id: Schema.NullOr(id),
  accepted_sequence: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u))),
});

type CandidateDelivery = typeof CandidateDelivery.Type;

function admissionOrder(events: readonly CandidateDelivery[]) {
  const historical = events
    .filter((e) => e.accepted_sequence === null)
    .sort((a, b) => (a.received_at < b.received_at ? -1 : a.received_at > b.received_at ? 1 : 0));

  const latest = new Map<string, string>();

  for (const e of historical) {
    if (e.canonical_delivery_id !== null || e.legacy_canonical_delivery_id !== null)
      throw failed("A historical delivery has incomplete candidate provenance.");

    // Without the native acceptance sequence a tied owner or business clock cannot establish causality.
    for (const id of [JSON.stringify(["owner", e.event.externalId]), businessKey(e.event)]) {
      if (latest.get(id) === e.received_at)
        throw failed(
          "Candidate admission order is ambiguous. Reconcile the tied historical deliveries.",
        );
      latest.set(id, e.received_at);
    }
  }

  const sequenced = events
    .flatMap((e) =>
      e.accepted_sequence === null ? [] : [{ event: e, sequence: BigInt(e.accepted_sequence) }],
    )
    .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0));

  for (const [i, row] of sequenced.entries())
    if (row.sequence === sequenced[i - 1]?.sequence)
      throw failed("Multiple candidate receipts claim the same admission sequence.");

  return [...historical, ...sequenced.map((r) => r.event)];
}

export function projectEvents(
  baseline: Image,
  live: Image,
  events: readonly CandidateDelivery[],
  org: string,
  from: string,
  to: string,
) {
  const archived = rows(baseline, "polar_admission_delivery", Delivery);
  const seen = new Set(archived.map((d) => d.delivery_id));
  const legacy = new Set(seen);

  const canonical = new Map(
    archived.flatMap((d) =>
      d.delivery_id === d.canonical_delivery_id ? [[d.business_key, d] as const] : [],
    ),
  );

  const owners = rows(live, "polar_admission_customer", Customer);
  const initial = rows(baseline, "polar_admission_customer", Customer);

  const byCustomer = new Map(
    initial.flatMap((c) => (c.customer_id === null ? [] : [[c.customer_id, c.user_id] as const])),
  );

  const known = new Map(initial.map((c) => [c.user_id, c]));
  const observed = new Map(known);

  for (const owner of owners) {
    const prior = known.get(owner.user_id);

    const previousOwner =
      owner.customer_id === null ? undefined : byCustomer.get(owner.customer_id);

    if (
      (prior?.customer_id != null && prior.customer_id !== owner.customer_id) ||
      (previousOwner !== undefined && previousOwner !== owner.user_id)
    )
      throw failed("A Polar customer or external ID was rebound after the source fence.");
    known.set(owner.user_id, owner);

    if (!prior)
      observed.set(owner.user_id, { ...owner, tier: "free", state_at: null, state_products: null });
  }

  const catalog = new Map(
    rows(live, "polar_admission_product", Product).map((p) => [p.product_id, p.tier]),
  );

  const subs = new Map(
    rows(baseline, "polar_admission_subscription", Subscription).map((s) => [s.subscription_id, s]),
  );

  const checkouts = new Set(
    [...subs.values()].flatMap((s) => (s.checkout_id === null ? [] : [s.checkout_id])),
  );

  const records: RecordImage[] = [];

  for (const d of admissionOrder(events)) {
    const e = d.event;
    const time = utc6(e.occurredAt);
    const owner = observed.get(e.externalId);
    const key = businessKey(e);
    const first = canonical.get(key);
    const ids = productsOf(e);
    const tier = tierOf(ids, catalog);

    if (
      !owner ||
      known.get(e.externalId)?.customer_id !== e.customerId ||
      seen.has(d.delivery_id) ||
      d.delivery_id !== e.deliveryId ||
      d.digest !== e.digest ||
      e.organizationId !== org ||
      utc6(d.received_at) !== d.received_at ||
      d.received_at <= from ||
      d.received_at > to ||
      time > to
    )
      throw failed("Candidate delivery collides or has no verified scope, time or owner.");
    seen.add(d.delivery_id);
    const canonicalId = first?.delivery_id ?? d.delivery_id;

    if (d.accepted_sequence !== null) {
      const legacyId = legacy.has(canonicalId) ? canonicalId : null;

      if (
        d.legacy_canonical_delivery_id !== legacyId ||
        d.canonical_delivery_id !== (legacyId === null ? canonicalId : null)
      )
        throw failed(
          "The candidate acceptance sequence disagrees with its durable canonical receipt.",
        );
    }

    if (first) {
      if (d.outcome !== "repeated" || semantics(e) !== semantics(decodeEvent(first.event, strict)))
        throw failed("Two deliveries disagree about the same business event.");
    } else {
      if (time <= from)
        throw failed("Missing legacy completion for an event before or during the Polar fence.");

      if (e.type === "subscription.created") {
        const sub = subs.get(e.subscriptionId);

        if (sub) {
          if (
            d.outcome !== "repeated" ||
            sub.customer_id !== e.customerId ||
            sub.user_id !== e.externalId ||
            sub.product_id !== e.productId ||
            (sub.checkout_id !== null && sub.checkout_id !== e.checkoutId)
          )
            throw failed("Conflicting or repeated subscription creation effects.");
        } else {
          if (
            d.outcome !== "applied" ||
            (owner.state_at !== null && owner.state_at > time) ||
            (e.checkoutId !== null && checkouts.has(e.checkoutId))
          )
            throw failed("Unexplained out-of-order subscription creation.");
          subs.set(e.subscriptionId, {
            subscription_id: e.subscriptionId,
            user_id: e.externalId,
            customer_id: e.customerId,
            product_id: e.productId,
            checkout_id: e.checkoutId,
          });

          if (e.checkoutId !== null) checkouts.add(e.checkoutId);
        }
      } else if (owner.state_at === time) {
        if (d.outcome !== "repeated" || owner.state_products !== JSON.stringify(ids))
          throw failed("Conflicting snapshots share the same verified event time.");
      } else if (owner.state_at !== null && owner.state_at > time) {
        if (d.outcome !== "stale" || (tier !== "full" && owner.tier === "full"))
          throw failed("Unexplained stale downgrade or applied out-of-order customer state.");
      } else {
        if (d.outcome !== "applied") throw failed("Candidate skipped a new customer state change.");
        observed.set(e.externalId, {
          ...owner,
          tier,
          state_at: time,
          state_products: JSON.stringify(ids),
        });
      }
    }

    const detail = {
      delivery_id: d.delivery_id,
      digest: d.digest,
      event: JSON.stringify(e),
      business_key: key,
      canonical_delivery_id: canonicalId,
      outcome: d.outcome,
      source: "candidate" as const,
      tier,
      active_count: ids.length,
      received_at: d.received_at,
    };

    if (!first) canonical.set(key, detail);
    records.push(recordOf("polar_admission_delivery", detail));
  }

  for (const c of owners) {
    const last = observed.get(c.user_id);

    if (
      !last ||
      c.tier !== last.tier ||
      c.state_at !== last.state_at ||
      c.state_products !== last.state_products
    )
      throw failed(
        "The verified event history does not reproduce the candidate customer clock or tier.",
      );
  }

  return { records, subs };
}
