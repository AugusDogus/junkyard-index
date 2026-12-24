import { Schema } from "effect";

const Analytics = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(/^phc_[A-Za-z0-9]{20,100}$/u)),
  host: Schema.Literals(["https://us.i.posthog.com", "https://eu.i.posthog.com"]),
});

export type PricingAnalytics = typeof Analytics.Type;

export const BillingOverview = Schema.Literals([
  "none",
  "stripe-checkout",
  "checkout-paused",
  "active-lite",
  "active-full",
  "needs_attention",
  "unavailable",
]);

export type BillingOverview = typeof BillingOverview.Type;

export const Viewer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("account"),
    billing: Schema.optional(BillingOverview),
  }),
  Schema.Struct({ kind: Schema.Literal("guest"), analytics: Schema.optional(Analytics) }),
]);

export type PricingViewer = typeof Viewer.Type | { kind: "pending" } | { kind: "unavailable" };

export type Interval = "monthly" | "annual";

export const tiers = ["free", "lite", "full"] as const;

export const publicTiers = ["free", "full"] as const;

export type Tier = (typeof tiers)[number];

export const plans = {
  free: {
    name: "Free",
    monthly: 0,
    annual: 0,
    description: "Look up vehicles across the yards we index and keep one saved search.",
    features: [
      "Unlimited searches",
      "Search by year, make, model, or VIN",
      "Year range and distance radius filters",
      "The first 24 results of every search",
      "1 saved search (no alerts)",
      "No credit card required",
    ],
  },
  lite: {
    name: "Lite",
    monthly: 3,
    annual: 30,
    description: "Legacy plan for existing subscribers.",
    features: [
      "Everything in Free",
      "Every result, not just the first 24",
      "Filter by source, make, color, state, and yard",
      "Unlimited saved searches",
      "Keep your filters between visits",
    ],
  },
  full: {
    name: "Full",
    monthly: 7,
    annual: 60,
    description: "Every result, all power filters, unlimited saved searches, and arrival alerts.",
    features: [
      "7-day free trial for first-time subscribers",
      "Every result, not just the first 24",
      "Filter by source, make, color, state, and yard",
      "Unlimited saved searches",
      "Daily email and Discord arrival alerts",
      "Choose alerts for each saved search",
    ],
  },
} as const;

export function price(tier: Tier, interval: Interval) {
  const plan = plans[tier];
  const monthly = interval === "monthly" ? plan.monthly : plan.annual / 12;
  const amount = "$" + (Number.isInteger(monthly) ? monthly : monthly.toFixed(2));

  const detail =
    tier === "free"
      ? "Free to use"
      : interval === "annual"
        ? "$" + plan.annual + " billed annually"
        : "$" + plan.monthly * 12 + " / year, billed monthly";

  return { amount, detail };
}

export function annualSavingsPercent(tier: Tier): number {
  const plan = plans[tier];
  const yearly = plan.monthly * 12;

  if (yearly <= 0 || plan.annual >= yearly) return 0;

  return Math.round(((yearly - plan.annual) / yearly) * 100);
}

export function maxAnnualSavingsPercent(): number {
  return Math.max(...publicTiers.map(annualSavingsPercent));
}

export function pricingStructuredData(origin: string) {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Junkyard Index",
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Web",
    url: origin + "/pricing",
    offers: publicTiers.map((tier) => {
      const plan = plans[tier];

      const base = {
        "@type": "Offer" as const,
        name: "Junkyard Index " + plan.name,
        description: plan.description,
        price: String(plan.monthly),
        priceCurrency: "USD" as const,
        url: origin + "/pricing",
      };

      if (plan.monthly <= 0) return base;

      return {
        ...base,
        priceSpecification: {
          "@type": "UnitPriceSpecification" as const,
          price: String(plan.monthly),
          priceCurrency: "USD" as const,
          unitCode: "MON" as const,
        },
      };
    }),
  };
}

type PlanAction =
  | { kind: "link"; href: string; label: string }
  | { kind: "disabled"; label: string };

export function planAction(viewer: PricingViewer, tier: Tier, interval: Interval): PlanAction {
  switch (viewer.kind) {
    case "pending":
      return { kind: "disabled", label: "Checking account" };
    case "unavailable":
      return { kind: "disabled", label: "Account unavailable" };
    case "account": {
      switch (viewer.billing) {
        case "stripe-checkout":
        case "none": {
          if (tier === "free") return { kind: "disabled", label: "Current plan" };
          const selection = new URLSearchParams({ tier, interval });

          return {
            kind: "link",
            label: tier === "full" ? "Start 7-day free trial" : "Get " + plans[tier].name,
            href: "/subscribe?" + selection,
          };
        }

        case "active-lite":
          if (tier === "free") return { kind: "disabled", label: "Included in Lite" };

          return {
            kind: "link",
            label: tier === "lite" ? "Manage Lite" : "Change to Full",
            href: "/settings/billing",
          };

        case "active-full":
          if (tier === "free") return { kind: "disabled", label: "Included in Full" };

          return {
            kind: "link",
            label: tier === "full" ? "Manage Full" : "Change to Lite",
            href: "/settings/billing",
          };

        case "needs_attention":
          if (tier === "free") return { kind: "disabled", label: "Free account active" };

          return {
            kind: "link",
            label: "Manage Subscription",
            href: "/settings/billing",
          };

        case "checkout-paused":
          return { kind: "disabled", label: tier === "free" ? "Current plan" : "Checkout paused" };
        case "unavailable":
        case undefined:
          return {
            kind: "disabled",
            label: tier === "free" ? "Free account active" : "Subscription unavailable",
          };
      }
    }

    case "guest": {
      if (tier === "free")
        return { kind: "link", label: "Create Free Account", href: "/auth/sign-up" };
      const selection = new URLSearchParams({ tier, interval });

      return {
        kind: "link",
        label: tier === "full" ? "Start 7-day free trial" : "Get " + plans[tier].name,
        href: "/auth/sign-up?returnTo=" + encodeURIComponent("/subscribe?" + selection),
      };
    }
  }
}
