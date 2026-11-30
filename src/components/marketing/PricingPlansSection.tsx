"use client";

import { useSyncExternalStore } from "react";
import {
  PricingPlanGrid,
  pricingCtaStyle,
  type PricingSourcePage,
} from "~/components/marketing/PricingPlanGrid";
import { TrackedPricingButton } from "~/components/marketing/TrackedPricingButton";
import { Button } from "~/components/ui/button";
import { useSubscriptionDestination } from "~/hooks/use-subscription-destination";
import { useSession } from "~/lib/auth-client";
import { PLANS } from "~/lib/plans";
import {
  resolvePricingPlanCta,
  resolvePricingViewerState,
  type PricingInitialViewer,
  type PricingPlanCta,
} from "~/lib/pricing-plan-cta";
import type { SubscriptionAction } from "~/lib/subscription-action";
import { EnsureAppProviders } from "~/components/AppProviders";

const subscribeNever = () => () => {};

type PricingPlansSectionProps = {
  initialViewer: PricingInitialViewer;
  sourcePage?: PricingSourcePage;
};

/** The plans and their actions; brings its own app providers where needed. */
export function PricingPlansSection(props: PricingPlansSectionProps) {
  return (
    <EnsureAppProviders>
      <PricingPlans {...props} />
    </EnsureAppProviders>
  );
}

function PricingPlans({
  initialViewer,
  sourcePage = "pricing",
}: PricingPlansSectionProps) {
  const { data: session, isPending } = useSession();
  // False on the server and during hydration, true afterwards. The session
  // can resolve before this boundary hydrates; until then the buttons must
  // match the server's, which had no session.
  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const isLoggedIn = Boolean(session?.user);
  const viewer = resolvePricingViewerState({
    initialViewer,
    isPending: isPending || !hydrated,
    isRegistered: isLoggedIn,
  });
  const { state: subscriptionState, openAction } = useSubscriptionDestination({
    source: "pricing_flow",
    enabled: viewer.kind === "registered",
  });

  return (
    <PricingPlanGrid
      sourcePage={sourcePage}
      cta={(tier, interval, featured) => (
        <PricingPlanCtaButton
          cta={resolvePricingPlanCta({
            viewer,
            tier,
            interval,
            account: subscriptionState,
          })}
          featured={featured}
          sourcePage={sourcePage}
          onAction={(action) => void openAction(action)}
        />
      )}
    />
  );
}

function PricingPlanCtaButton({
  cta,
  featured,
  sourcePage,
  onAction,
}: {
  cta: PricingPlanCta;
  featured: boolean;
  sourcePage: PricingSourcePage;
  onAction(action: SubscriptionAction): void;
}) {
  const { variant, className } = pricingCtaStyle(featured);
  switch (cta.kind) {
    case "disabled":
      return (
        <Button variant={variant} className={className} disabled>
          {cta.label}
        </Button>
      );
    case "signup":
      return (
        <TrackedPricingButton
          href={cta.href}
          label={cta.label}
          sourcePage={sourcePage}
          ctaLocation="pricing_plan"
          variant={variant}
          className={className}
        />
      );
    case "checkout":
      return (
        <Button
          variant={variant}
          className={className}
          onClick={() => onAction(cta)}
        >
          Get {PLANS[cta.selection.tier].name}
        </Button>
      );
    case "portal":
      const targetTier = cta.selection.tier;
      return (
        <Button
          variant={variant}
          className={className}
          onClick={() => onAction(cta)}
        >
          {cta.account.kind === "needs_attention"
            ? "Manage Subscription"
            : cta.account.tier === targetTier
              ? `Manage ${PLANS[targetTier].name}`
              : `Change to ${PLANS[targetTier].name}`}
        </Button>
      );
  }
}
