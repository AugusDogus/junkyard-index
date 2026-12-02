import { randomUUID } from "node:crypto";
import type { PlanTier } from "~/lib/plans";
import {
  resolvePlanTierFromCustomerState,
  type EntitlementProduct,
} from "./plan-tier";
import type { PlanTierService } from "./plan-tier-service";
import { polarTime } from "./polar-admission-event";
import type { admitPolarEvent, PolarEvent } from "./polar-admission";
import type {
  PolarEffectClaim,
  PolarExternalEffect,
} from "./polar-admission-outbox";
import type { deliverPolarEffect, PolarDispatch } from "./polar-effects";
import { verifyIngress } from "./polar-ingress-wire";

type Disposition = Awaited<ReturnType<typeof deliverPolarEffect>>;

interface Receiver {
  organizationId: string;
  secret: string;
  products: readonly EntitlementProduct[];
  beginTierSnapshot: PlanTierService["beginTierSnapshot"];
  admit(event: PolarEvent, tier: PlanTier): ReturnType<typeof admitPolarEvent>;
  claim(
    delivery: string,
    kind: PolarExternalEffect,
    token: string,
  ): Promise<PolarEffectClaim>;
  finish(
    delivery: string,
    kind: PolarExternalEffect,
    token: string,
    result: Disposition,
  ): Promise<boolean>;
  deliver(claim: PolarDispatch): Promise<Disposition>;
}

const received = () => Response.json({ received: true });
const retry = () =>
  new Response("Polar handoff pending. Retry this delivery.", { status: 503 });
const conflict = () =>
  new Response("Polar handoff identity conflict. Reconcile this delivery.", {
    status: 409,
  });

export async function receivePolarWebhook(
  request: Request,
  receiver: Receiver,
): Promise<Response> {
  if (!receiver.organizationId || !receiver.secret) return retry();

  try {
    const wire = await verifyIngress(request, receiver.secret);
    switch (wire.kind) {
      case "invalid":
        return new Response("Invalid Polar webhook.", { status: 400 });
      case "oversized":
        return new Response("Polar webhook exceeds 1 MiB.", { status: 413 });
      case "unbound":
        return conflict();
      case "ignored":
        return received();
    }
    const event = wire.event;
    if (event.organizationId !== receiver.organizationId) return conflict();

    const products =
      event.type === "subscription.created"
        ? [event.productId]
        : event.productIds;
    const tier = resolvePlanTierFromCustomerState(
      {
        activeSubscriptions: products.map((productId) => ({ productId })),
      },
      receiver.products,
    );
    if (tier.kind !== "resolved") return conflict();

    const stateAt = polarTime(event.occurredAt);
    if (!stateAt) return conflict();
    using snapshot =
      event.type === "customer.state_changed"
        ? receiver.beginTierSnapshot(event.externalId, stateAt)
        : undefined;
    const admission = await receiver.admit(event, tier.tier);
    if (admission.status === "applied") snapshot?.remember(tier.tier);
    if (admission.status === "conflict") return conflict();
    if (!("effectDeliveryId" in admission)) return retry();
    const delivery = admission.effectDeliveryId;
    const kinds: readonly PolarExternalEffect[] =
      event.type === "subscription.created"
        ? ["subscription_created", "conversion"]
        : ["subscription_state_changed"];
    for (const kind of kinds) {
      const token = randomUUID();
      const claim = await receiver.claim(delivery, kind, token);
      switch (claim.status) {
        case "confirmed":
        case "disabled":
        case "absent":
          continue;
        case "busy":
        case "uncertain":
        case "fenced":
          return retry();
      }
      const result = await receiver.deliver({ ...claim, kind, token });
      if (
        !(await receiver.finish(delivery, kind, token, result)) ||
        result.status === "uncertain"
      )
        return retry();
    }
    return received();
  } catch {
    // A thrown ledger write may have committed. A redelivery rechecks the durable claim.
    return retry();
  }
}
