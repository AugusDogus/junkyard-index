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

const RegionCode = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,4}$/u));

export const Viewer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("account"),
    billing: Schema.optional(BillingOverview),
    trialEligible: Schema.optional(Schema.Boolean),
    region: Schema.optional(RegionCode),
  }),
  Schema.Struct({
    kind: Schema.Literal("guest"),
    analytics: Schema.optional(Analytics),
    region: Schema.optional(RegionCode),
  }),
]);

export type PricingViewer = typeof Viewer.Type | { kind: "pending" } | { kind: "unavailable" };

export type Interval = "monthly" | "annual";

export const tiers = ["free", "lite", "full"] as const;

export const publicTiers = ["free", "full"] as const;

export type Tier = (typeof tiers)[number];

export const PAID_PLAN_NAME = "Full access";
export const PAID_PLAN_LABEL = PAID_PLAN_NAME.toLowerCase();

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
    name: PAID_PLAN_NAME,
    monthly: 7,
    annual: 60,
    description: "Every result, all power filters, unlimited saved searches, and arrival alerts.",
    features: [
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
        name: "Junkyard Index " + (tier === "full" ? PAID_PLAN_LABEL : plan.name),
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

export type TrialEligibility = "confirmed" | "ineligible" | "unconfirmed";

function parseTrialEligibleHeader(raw: string | null | undefined): boolean | null {
  if (raw === "true") return true;

  if (raw === "false") return false;

  return null;
}

function resolveEligibility(input: {
  readonly signedIn: boolean;
  readonly overview: BillingOverview | null;
  readonly trialEligible: boolean | null;
}): TrialEligibility {
  if (input.signedIn && input.overview === "stripe-checkout" && input.trialEligible === true) {
    return "confirmed";
  }

  if (input.signedIn && input.overview === "stripe-checkout" && input.trialEligible === false) {
    return "ineligible";
  }

  return "unconfirmed";
}

function fromPricingViewer(viewer: PricingViewer): TrialEligibility {
  if (viewer.kind !== "account") return "unconfirmed";

  return resolveEligibility({
    signedIn: true,
    overview: viewer.billing ?? null,
    trialEligible: viewer.trialEligible ?? null,
  });
}

function priceSentence(interval: Interval): string {
  const plan = plans.full;

  return interval === "annual"
    ? `$${plan.annual}/yr (${price("full", "annual").amount}/mo)`
    : `$${plan.monthly}/mo`;
}

function indefiniteArticle(phrase: string): "a" | "an" {
  return /^[aeiou]/iu.test(phrase.trim()) ? "an" : "a";
}

function signupHref(signedIn: boolean, returnTo?: string | null): string {
  const params = new URLSearchParams({ tier: "full", interval: "annual" });

  if (returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//")) {
    params.set("returnTo", returnTo);
  }

  const subscribe = "/subscribe?" + params.toString();

  return signedIn ? subscribe : "/auth/sign-up?returnTo=" + encodeURIComponent(subscribe);
}

const SEVEN_DAY = "7\u2011day";
const FIRST_TIME = "first\u2011time";
const BADGE_LABEL = `${SEVEN_DAY} free trial`;
const START_TRIAL_LABEL = `Start ${SEVEN_DAY} free trial`;
const FIRST_TIME_QUALIFIER = `${SEVEN_DAY} free trial for ${FIRST_TIME} subscribers`;

function pricingCardOffersTrial(viewer: PricingViewer, eligibility: TrialEligibility): boolean {
  if (viewer.kind === "guest") return true;

  if (eligibility === "confirmed") return true;

  return viewer.kind === "account" && viewer.billing === "none" && viewer.trialEligible !== false;
}

function pricingCardSubline(viewer: PricingViewer, eligibility: TrialEligibility): string | null {
  if (viewer.kind === "guest") {
    return `For ${FIRST_TIME} subscribers. Cancel anytime.`;
  }

  if (viewer.kind !== "account") return null;

  if (viewer.billing === "stripe-checkout") {
    if (eligibility === "confirmed") return "$0 due today. Cancel anytime.";

    return "Cancel anytime.";
  }

  if (viewer.billing === "none") {
    return viewer.trialEligible === false
      ? "Cancel anytime."
      : `For ${FIRST_TIME} subscribers. Cancel anytime.`;
  }

  return null;
}

function pricingProofLine(eligibility: TrialEligibility): string {
  if (eligibility === "confirmed") {
    return `${SEVEN_DAY} free trial for ${PAID_PLAN_LABEL}. $0 due today, cancel anytime.`;
  }

  if (eligibility === "ineligible") {
    return `${PAID_PLAN_NAME} is ${price("full", "annual").amount}/mo billed annually ($${plans.full.annual}/yr) or $${plans.full.monthly}/mo. Cancel anytime.`;
  }

  return `${PAID_PLAN_NAME} includes a ${FIRST_TIME_QUALIFIER}. Cancel anytime.`;
}

function modalSubline(interval: Interval): string {
  return interval === "annual"
    ? `${price("full", "annual").amount} a month, billed $${plans.full.annual} a year.`
    : `$${plans.full.monthly} a month, billed monthly.`;
}

function modalConsentRenewal(
  interval: Interval,
  options: { readonly offersTrial: boolean; readonly confirmedTrial: boolean },
): string {
  const renewal =
    interval === "annual"
      ? `and to renew at $${plans.full.annual} a year until I cancel in billing settings`
      : `and to renew at $${plans.full.monthly} a month until I cancel in billing settings`;

  if (options.confirmedTrial) {
    return `${renewal}, with the first charge after the ${SEVEN_DAY} free trial.`;
  }

  if (options.offersTrial) {
    return `${renewal}, with the first charge after the ${SEVEN_DAY} free trial for ${FIRST_TIME} subscribers.`;
  }

  return `${renewal}.`;
}

function modalCtaLabel(offersTrial: boolean, sessionCreated: boolean): string {
  if (sessionCreated) return "Retry Stripe checkout";

  return offersTrial ? START_TRIAL_LABEL : "Continue to checkout";
}

function subscribeLead(eligibility: TrialEligibility): string {
  return eligibility === "confirmed"
    ? "$0 due today for 7 days. Confirm renewal terms below to continue to Stripe."
    : "Confirm your plan and renewal terms to continue to secure checkout.";
}

function subscribeCtaLabel(eligibility: TrialEligibility, stripe: boolean): string {
  if (eligibility === "confirmed" && stripe) return START_TRIAL_LABEL;

  return stripe ? "Continue to checkout" : "Continue to Polar checkout";
}

function featuresFor(tier: Tier, _eligibility: TrialEligibility): readonly string[] {
  return plans[tier].features;
}

export const FullTrial = {
  planName: PAID_PLAN_NAME,
  planLabel: PAID_PLAN_LABEL,
  SEVEN_DAY,
  FIRST_TIME,
  badgeLabel: BADGE_LABEL,
  startTrialLabel: START_TRIAL_LABEL,
  FIRST_TIME_QUALIFIER,
  alertNote: `${FIRST_TIME_QUALIFIER}.`,
  alertPrimaryCtaLabel: "Get arrival alerts",
  parseTrialEligibleHeader,
  resolveEligibility,
  fromPricingViewer,
  pricingCardOffersTrial,
  pricingCardSubline,
  priceSentence,
  indefiniteArticle,
  signupHref,
  pricingProofLine,
  modalSubline,
  modalConsentRenewal,
  modalCtaLabel,
  subscribeLead,
  subscribeCtaLabel,
  featuresFor,
} as const;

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
        case "stripe-checkout": {
          if (tier === "free") return { kind: "disabled", label: "Current plan" };
          const selection = new URLSearchParams({ tier, interval });

          return {
            kind: "link",
            label:
              tier === "full"
                ? viewer.trialEligible === true
                  ? START_TRIAL_LABEL
                  : "Continue to checkout"
                : "Get " + plans[tier].name,
            href: "/subscribe?" + selection,
          };
        }

        case "none": {
          if (tier === "free") return { kind: "disabled", label: "Current plan" };
          const selection = new URLSearchParams({ tier, interval });

          return {
            kind: "link",
            label:
              tier === "full"
                ? viewer.trialEligible === false
                  ? "Continue to checkout"
                  : START_TRIAL_LABEL
                : "Get " + plans[tier].name,
            href: "/subscribe?" + selection,
          };
        }

        case "active-lite":
          if (tier === "free") return { kind: "disabled", label: "Included in Lite" };

          return {
            kind: "link",
            label: tier === "lite" ? "Manage Lite" : "Change to " + PAID_PLAN_LABEL,
            href: "/settings/billing",
          };

        case "active-full":
          if (tier === "free") {
            return { kind: "disabled", label: "Included in " + PAID_PLAN_LABEL };
          }

          return {
            kind: "link",
            label: tier === "full" ? "Manage subscription" : "Change to Lite",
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
        label: tier === "full" ? START_TRIAL_LABEL : "Get " + plans[tier].name,
        href: "/auth/sign-up?returnTo=" + encodeURIComponent("/subscribe?" + selection),
      };
    }
  }
}
