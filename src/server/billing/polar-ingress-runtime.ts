import { env } from "~/env";
import { db } from "~/lib/db";
import { polarClient } from "~/lib/polar";
import { bindPolarCustomer } from "./polar-customer-link";
import { entitlementBillingProducts } from "./configured-product-catalog";
import { admitPolarEvent } from "./polar-admission";
import { claimPolarEffect, finishPolarEffect } from "./polar-admission-outbox";
import { deliverPolarEffect } from "./polar-effects";
import { receivePolarWebhook } from "./polar-ingress";
import { beginTierSnapshot } from "./user-plan";

export const readLegacyPolarCustomer = (externalId: string) =>
  polarClient.customers.getExternal(
    { externalId },
    { timeoutMs: 5000, retries: { strategy: "none" } },
  );

export function legacyPolarScope(generation: string) {
  return {
    environment: "production",
    organizationId: env.POLAR_HANDOFF_ORGANIZATION_ID ?? "",
    generation,
  } as const;
}

export async function linkLegacySignup(userId: string, generation: string) {
  const scope = legacyPolarScope(generation);
  const result = await bindPolarCustomer(
    db,
    scope,
    userId,
    readLegacyPolarCustomer,
  );
  if (result.status === "conflict" || result.status === "pending")
    console.error(
      "Polar signup identity remains unverified. Reconcile the customer by external ID before handoff.",
    );
}

export function receiveLegacyWebhook(request: Request, generation: string) {
  const scope = legacyPolarScope(generation);
  return receivePolarWebhook(request, {
    organizationId: scope.organizationId,
    secret: env.POLAR_WEBHOOK_SECRET,
    products: entitlementBillingProducts,
    beginTierSnapshot,
    admit: (event, tier) =>
      admitPolarEvent(db, scope, event, tier, readLegacyPolarCustomer),
    claim: (delivery, kind, token) =>
      claimPolarEffect(db, scope, delivery, kind, token),
    finish: (delivery, kind, token, result) =>
      finishPolarEffect(db, scope, delivery, kind, token, result),
    deliver: (claim) =>
      deliverPolarEffect(claim, {
        posthogHost: env.NEXT_PUBLIC_POSTHOG_HOST,
        posthogKey: env.NEXT_PUBLIC_POSTHOG_KEY,
        conversionId: env.GOOGLE_ADS_CONVERSION_ID,
        conversionLabel: env.GOOGLE_ADS_CONVERSION_LABEL,
      }),
  });
}
