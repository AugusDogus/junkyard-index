import { env } from "~/env";
import { db } from "~/lib/db";
import { entitlementBillingProducts } from "./configured-product-catalog";
import { admitPolarEvent } from "./polar-admission";
import { claimPolarEffect, finishPolarEffect } from "./polar-admission-outbox";
import { deliverPolarEffect } from "./polar-effects";
import { receivePolarWebhook } from "./polar-ingress";

export function receiveLegacyWebhook(request: Request, generation: string) {
  const scope = {
    environment: "production",
    organizationId: env.POLAR_HANDOFF_ORGANIZATION_ID ?? "",
    generation,
  } as const;
  return receivePolarWebhook(request, {
    organizationId: scope.organizationId,
    secret: env.POLAR_WEBHOOK_SECRET,
    products: entitlementBillingProducts,
    admit: (event, tier) => admitPolarEvent(db, scope, event, tier),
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
