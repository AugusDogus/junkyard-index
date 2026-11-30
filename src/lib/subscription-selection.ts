import {
  isBillingInterval,
  isPaidPlanTier,
  type BillingInterval,
  type PaidPlanTier,
} from "~/lib/plans";

export interface SubscriptionSelection {
  tier: PaidPlanTier;
  interval: BillingInterval;
}

export function parseSubscriptionSelection(input: {
  tier: unknown;
  interval: unknown;
}): SubscriptionSelection {
  return {
    tier: isPaidPlanTier(input.tier) ? input.tier : "full",
    interval: isBillingInterval(input.interval) ? input.interval : "monthly",
  };
}

export function subscriptionReturnTo(selection: SubscriptionSelection): string {
  const params = new URLSearchParams([
    ["tier", selection.tier],
    ["interval", selection.interval],
  ]);
  return `/subscribe?${params.toString()}`;
}

/**
 * The plan a return path (such as a sign-up's `returnTo`) goes on to check
 * out, as /subscribe reads it, or null when it leads anywhere else.
 */
export function subscriptionSelectionAfter(
  returnTo: string,
): SubscriptionSelection | null {
  const url = new URL(returnTo, "https://return-to.invalid");
  if (url.pathname !== "/subscribe") return null;
  return parseSubscriptionSelection({
    tier: url.searchParams.get("tier"),
    interval: url.searchParams.get("interval"),
  });
}
