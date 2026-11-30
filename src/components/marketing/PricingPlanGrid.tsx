"use client";

import { useState, type ReactNode } from "react";
import { PricingPlanCard } from "~/components/marketing/PricingPlanCard";
import { TrackedPricingButton } from "~/components/marketing/TrackedPricingButton";
import { PLAN_TIERS, type BillingInterval, type PlanTier } from "~/lib/plans";
import { guestPricingPlanCta } from "~/lib/pricing-plan-cta";
import { cn } from "~/lib/utils";

const BILLING_INTERVALS: readonly { value: BillingInterval; label: string }[] =
  [
    { value: "monthly", label: "Monthly" },
    { value: "annual", label: "Annual" },
  ];

export type PricingSourcePage = "home" | "pricing";

/** A plan action's look: the featured plan's is the primary one. */
export function pricingCtaStyle(featured: boolean) {
  return {
    variant: featured ? "default" : "outline",
    // On the board the primary action is the board's off-white plate in both
    // themes; the page's own primary fill is dark by day and would vanish.
    className: cn(
      "h-12 w-full",
      featured &&
        "border-board-ink bg-board-ink text-board hover:border-white hover:bg-white focus-visible:outline-figure",
    ),
  } as const;
}

/**
 * The billing interval toggle and the plan cards. `cta` renders each plan's
 * action for the chosen interval.
 */
export function PricingPlanGrid({
  sourcePage,
  cta,
}: {
  sourcePage: PricingSourcePage;
  cta(tier: PlanTier, interval: BillingInterval, featured: boolean): ReactNode;
}) {
  const [interval, setInterval] = useState<BillingInterval>("annual");
  return (
    <div>
      <div
        className="border-rule-strong flex w-fit border"
        aria-label="Billing interval"
        role="group"
      >
        {BILLING_INTERVALS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={cn(
              "board-step focus-visible:outline-focus not-first:border-rule-strong h-11 px-5 text-sm font-medium outline-none not-first:border-l focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid",
              interval === option.value
                ? "bg-ink text-paper"
                : "text-ink hover:bg-paper-2",
            )}
            aria-pressed={interval === option.value}
            onClick={() => setInterval(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div className="mt-8 grid gap-4 md:grid-cols-3 lg:gap-8">
        {PLAN_TIERS.map((tier) => {
          const featured = tier === "lite";
          return (
            <PricingPlanCard
              key={tier}
              tier={tier}
              interval={interval}
              featured={featured}
              heading={sourcePage === "home" ? "h3" : "h2"}
              cta={cta(tier, interval, featured)}
            />
          );
        })}
      </div>

      {interval === "annual" && (
        <p className="text-ink-2 mt-6 text-sm">
          Annual plans are billed once per year. Manage or cancel anytime from
          your subscription portal.
        </p>
      )}
    </div>
  );
}

/**
 * The plans with sign-up links, for a page only signed-out visitors reach.
 * It needs no session, tRPC, or billing client, so the page ships none.
 */
export function GuestPricingPlans({
  sourcePage,
}: {
  sourcePage: PricingSourcePage;
}) {
  return (
    <PricingPlanGrid
      sourcePage={sourcePage}
      cta={(tier, interval, featured) => {
        const { href, label } = guestPricingPlanCta(tier, interval);
        return (
          <TrackedPricingButton
            href={href}
            label={label}
            sourcePage={sourcePage}
            ctaLocation="pricing_plan"
            {...pricingCtaStyle(featured)}
          />
        );
      }}
    />
  );
}
