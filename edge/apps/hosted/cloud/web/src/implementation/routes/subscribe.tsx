import { Badge } from "@junkyard-index/marketing/ui/badge";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Link, createFileRoute, redirect } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { Result, Schema } from "effect";
import { Check } from "lucide-react";
import { useState } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import {
  BillingOverview as Overview,
  annualSavingsPercent,
  plans,
  price,
} from "@junkyard-index/marketing/pricing-plans";

const checkoutFailure =
  "Could not start checkout. Refresh to check your plan. If you opened another plan, finish that checkout or wait up to an hour for it to expire.";

const decode = Schema.decodeUnknownResult(Overview);

async function refresh(): Promise<typeof Overview.Type | "guest"> {
  try {
    const response = await fetch("/api/dashboard/billing-overview", {
      cache: "no-store",
      redirect: "error",
    });

    if (response.status === 401) return "guest";

    if (!response.ok) return "unavailable" as const;
    const result = decode(await response.json());

    return Result.isSuccess(result) ? result.success : "unavailable";
  } catch {
    return "unavailable" as const;
  }
}

const billing = createIsomorphicFn()
  .server(async (): Promise<typeof Overview.Type | "guest"> => {
    const result = decode(getRequestHeader("x-jyi-billing-overview"));

    return Result.isSuccess(result) ? result.success : ("unavailable" as const);
  })
  .client(refresh);

function signIn(selection: { tier: string; interval: string }) {
  return (
    "/auth/sign-in?returnTo=" + encodeURIComponent("/subscribe?" + new URLSearchParams(selection))
  );
}

export const Route = createFileRoute("/subscribe")({
  validateSearch: (input) => ({
    tier: input.tier === "lite" ? ("lite" as const) : ("full" as const),
    interval: input.interval === "annual" ? ("annual" as const) : ("monthly" as const),
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ deps }): Promise<typeof Overview.Type> => {
    const state = await billing();

    if (state === "guest") throw redirect({ href: signIn(deps), statusCode: 307 });

    return state;
  },
  head: () => ({
    meta: [
      { title: "Subscribe to Alerts | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: Subscribe,
});

function Subscribe() {
  const { tier, interval } = Route.useSearch();
  const [overview, setOverview] = useState<typeof Overview.Type>(Route.useLoaderData());
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState(false);

  async function retry() {
    setPending(true);
    const result = await refresh();

    if (result === "guest") window.location.assign(signIn({ tier, interval }));
    else setOverview(result);
    setPending(false);
  }

  const plan = plans[tier];
  const panel = "bg-card text-card-foreground rounded-xl border p-5 sm:p-6 shadow-xs";

  const button = buttonVariants({ size: "lg", className: "mt-4 w-full" });

  const stripe = overview === "stripe-checkout";

  const manage =
    overview === "active-lite" || overview === "active-full" || overview === "needs_attention";

  const subscribeUrl = new URL("https://junkyardindex.com/subscribe");
  subscribeUrl.search = new URLSearchParams({ tier, interval }).toString();

  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  async function startCheckout() {
    setCheckoutError(null);
    const provider = stripe ? ("stripe" as const) : ("polar" as const);
    recordBuyerEvent({
      event: "checkout_started",
      properties: { tier, interval, provider },
    });

    if (
      window.location.hostname !== "junkyardindex.com" &&
      window.location.hostname !== "www.junkyardindex.com"
    ) {
      window.location.assign(subscribeUrl.href);

      return;
    }

    setPending(true);

    try {
      const response = await fetch("/api/dashboard/billing-checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tier,
          interval,
          provider,
          termsVersion: AuthPage.termsVersion,
        }),
        redirect: "error",
      });

      if (response.status === 401) {
        window.location.assign(signIn({ tier, interval }));

        return;
      }

      if (!response.ok) {
        setCheckoutError(checkoutFailure);

        return;
      }

      const data = Schema.decodeUnknownResult(Schema.Struct({ url: Schema.NonEmptyString }))(
        await response.json(),
      );

      if (Result.isSuccess(data)) window.location.assign(data.success.url);
      else setCheckoutError(checkoutFailure);
    } catch {
      setCheckoutError(checkoutFailure);
    } finally {
      setPending(false);
    }
  }

  const savings = annualSavingsPercent(tier);
  const fullTrial = tier === "full" && stripe;

  return (
    <main className="mx-auto max-w-xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
      <h1 className="mb-1.5 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
        {tier === "lite" ? "Subscribe to Lite" : "Subscribe to alerts"}
      </h1>
      <p className="text-ink-2 mb-5 text-sm">
        {fullTrial
          ? "Start your 7-day free trial ($0 today) and review renewal terms before checkout."
          : "Review your plan and renewal terms before continuing to secure checkout."}
      </p>
      {checkoutError && (
        <p className="border-destructive/30 bg-destructive/10 text-destructive mb-4 rounded-lg border p-3 text-sm">
          {checkoutError}
        </p>
      )}
      {overview === "checkout-paused" && (
        <section className={panel}>
          <h2 className="text-base font-semibold">Checkout is temporarily paused</h2>
          <p className="text-ink-2 mt-2 text-sm">
            Your account and saved searches are unchanged. Please try again later.
          </p>
        </section>
      )}
      {overview === "unavailable" && (
        <section className={panel}>
          <h2 className="text-base font-semibold">Subscription status unavailable</h2>
          <p className="text-ink-2 mt-2 text-sm">
            We could not safely verify whether this account already has a subscription. No checkout
            was started.
          </p>
          <button className={button} disabled={pending} onClick={() => void retry()}>
            Try Again
          </button>
        </section>
      )}
      {manage && (
        <section className={panel}>
          <h2 className="text-base font-semibold">
            {overview === "needs_attention"
              ? "Subscription needs attention"
              : "Subscription already active"}
          </h2>
          <p className="text-ink-2 mt-2 text-sm">
            Manage your existing subscription instead of starting another checkout.
          </p>
          <a className={button} referrerPolicy="no-referrer" href="/settings/billing">
            Manage Subscription
          </a>
        </section>
      )}
      {(overview === "none" || stripe) && (
        <section className={panel}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{plan.name} Plan</h2>
              {fullTrial && <Badge>7-day free trial</Badge>}
            </div>
            <a
              href="/pricing"
              className="text-ink-2 hover:text-foreground shrink-0 text-xs font-medium underline underline-offset-4"
            >
              Change plan
            </a>
          </div>
          <p className="text-ink-2 mt-1 text-sm">
            {tier === "lite"
              ? "Every result, power filters, and unlimited saved searches."
              : "Every result, power filters, saved searches, and daily arrival alerts."}
          </p>
          <nav
            aria-label="Billing interval"
            className="bg-muted mt-4 grid grid-cols-2 gap-1 rounded-lg p-1 text-xs sm:text-sm"
          >
            <Link
              to="/subscribe"
              search={{ tier, interval: "monthly" }}
              replace
              aria-current={interval === "monthly" ? "page" : undefined}
              className={
                "flex items-center justify-center rounded-md px-2.5 py-1.5 text-center font-medium transition-colors " +
                (interval === "monthly"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground")
              }
            >
              {`Monthly (${price(tier, "monthly").amount}/mo)`}
            </Link>
            <Link
              to="/subscribe"
              search={{ tier, interval: "annual" }}
              replace
              aria-current={interval === "annual" ? "page" : undefined}
              className={
                "flex flex-wrap items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-center font-medium transition-colors " +
                (interval === "annual"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground")
              }
            >
              <span>{`Annual (${price(tier, "annual").amount}/mo)`}</span>
              {savings > 0 && <Badge variant="secondary">{`Save ${savings}%`}</Badge>}
            </Link>
          </nav>
          <div className="mt-4 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <p className="text-3xl font-semibold tracking-tight tabular-nums">
              ${plan[interval]}
              <span className="text-ink-2 text-base font-normal">
                /{interval === "annual" ? "year" : "month"}
              </span>
            </p>
            {interval === "annual" && (
              <span className="text-ink-2 text-xs tabular-nums">
                ({price(tier, interval).amount}/mo billed annually)
              </span>
            )}
          </div>
          {fullTrial && (
            <p className="text-foreground mt-1.5 text-sm font-medium">
              $0 due today. Includes a 7-day free trial for first-time subscribers.
            </p>
          )}
          <ul className="mt-3.5 grid gap-x-4 gap-y-1.5 border-y py-3 text-xs sm:grid-cols-2 sm:text-sm">
            {plan.features.map((feature) => (
              <li key={feature} className="flex items-start gap-2">
                <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="text-ink-2">{feature}</span>
              </li>
            ))}
          </ul>
          <p className="text-ink-2 mt-3.5 text-xs leading-relaxed sm:text-sm">
            {fullTrial
              ? "First-time subscribers will not be charged until the 7-day trial ends. Your subscription then renews automatically "
              : "Your subscription renews automatically "}
            {interval === "annual" ? "each year" : "each month"} until you cancel.
            {interval === "annual"
              ? " That is " + price(tier, interval).amount + " per month."
              : ""}{" "}
            You can cancel anytime from Manage Subscription.{" "}
            {stripe
              ? "You buy directly from whisp labs LLC. Stripe processes payment. Applicable taxes appear at checkout."
              : "Polar handles payment, taxes, billing, and payment-related refunds."}
          </p>
          <label className="bg-muted/50 mt-4 flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 text-xs sm:text-sm">
            <input
              type="checkbox"
              required
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-0.5 shrink-0"
            />
            <span>
              I agree to the{" "}
              <a href="/terms" className="underline underline-offset-4">
                Terms of Service
              </a>{" "}
              and acknowledge the{" "}
              <a href="/privacy" className="underline underline-offset-4">
                Privacy Policy
              </a>
              , including the recurring auto-renewal and cancellation terms above.
            </span>
          </label>
          <button
            type="button"
            className={button}
            disabled={!accepted || pending}
            onClick={() => void startCheckout()}
          >
            {pending
              ? "Starting checkout..."
              : fullTrial
                ? "Start 7-day free trial"
                : stripe
                  ? "Continue to Stripe checkout"
                  : "Continue to Polar checkout"}
          </button>
          {!accepted && !pending && (
            <p className="text-ink-3 mt-2 text-center text-xs">
              Check the box above to agree to renewal terms and continue.
            </p>
          )}
          {!stripe && (
            <p className="text-ink-3 mt-3 text-center text-xs">
              Your purchase is also subject to the{" "}
              <a
                href="https://polar.sh/legal/checkout-buyer-terms"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4"
              >
                Polar Buyer Terms and Conditions
              </a>
              .
            </p>
          )}
        </section>
      )}
    </main>
  );
}
