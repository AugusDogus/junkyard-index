import { Badge } from "@junkyard-index/marketing/ui/badge";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Link, createFileRoute, redirect } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { Result, Schema } from "effect";
import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import {
  BillingOverview as Overview,
  FullTrial,
  annualSavingsPercent,
  plans,
  price,
} from "@junkyard-index/marketing/pricing-plans";

const checkoutFailure =
  "Could not start checkout. Refresh to check your plan. If you opened another plan, finish that checkout or wait up to an hour for it to expire.";

const prepaidDeclined =
  "Prepaid cards do not work for subscriptions. You were not charged. Use a debit or credit card.";

const decode = Schema.decodeUnknownResult(Overview);

interface SubscribeBillingState {
  readonly overview: typeof Overview.Type;
  readonly trialEligible: boolean | null;
}

async function refresh(): Promise<SubscribeBillingState | "guest"> {
  try {
    const response = await fetch("/api/dashboard/billing-overview", {
      cache: "no-store",
      redirect: "error",
    });

    if (response.status === 401) return "guest";

    if (!response.ok) return { overview: "unavailable", trialEligible: null };
    const result = decode(await response.json());

    return {
      overview: Result.isSuccess(result) ? result.success : "unavailable",
      trialEligible: FullTrial.parseTrialEligibleHeader(
        response.headers.get("x-jyi-trial-eligible"),
      ),
    };
  } catch {
    return { overview: "unavailable", trialEligible: null };
  }
}

const billing = createIsomorphicFn()
  .server(async (): Promise<SubscribeBillingState | "guest"> => {
    const result = decode(getRequestHeader("x-jyi-billing-overview"));

    return {
      overview: Result.isSuccess(result) ? result.success : "unavailable",
      trialEligible: FullTrial.parseTrialEligibleHeader(getRequestHeader("x-jyi-trial-eligible")),
    };
  })
  .client(refresh);

function signIn(selection: {
  readonly tier: "full";
  readonly interval: "monthly" | "annual";
  readonly returnTo?: string | null | undefined;
  readonly legacyLite?: boolean | undefined;
}) {
  const base = AuthPage.subscribeHref(selection);
  const href = selection.legacyLite ? base + "&from=lite" : base;

  return "/auth/sign-in?returnTo=" + encodeURIComponent(href);
}

export const Route = createFileRoute("/subscribe")({
  validateSearch: (input) => {
    const tier = input.tier === "lite" ? ("lite" as const) : ("full" as const);
    const plan = input.plan === "lite" ? ("lite" as const) : undefined;
    const from = input.from === "lite" ? ("lite" as const) : undefined;
    const interval = input.interval === "annual" ? ("annual" as const) : ("monthly" as const);

    const declined = input.declined === "prepaid" ? ("prepaid" as const) : undefined;

    const returnTo = Schema.is(Schema.String)(input.returnTo)
      ? AuthPage.safeCheckoutReturn(input.returnTo)
      : null;

    return {
      tier,
      interval,
      ...(plan ? { plan } : undefined),
      ...(from ? { from } : undefined),
      ...(declined ? { declined } : undefined),
      ...(returnTo ? { returnTo } : undefined),
    };
  },
  loaderDeps: ({ search }) => search,
  loader: async ({ deps }): Promise<SubscribeBillingState> => {
    const state = await billing();

    if (state === "guest") {
      throw redirect({
        href: signIn({
          tier: "full",
          interval: deps.interval,
          returnTo: deps.returnTo,
          legacyLite: deps.tier === "lite" || deps.plan === "lite" || deps.from === "lite",
        }),
        statusCode: 307,
      });
    }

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
  const {
    tier: rawTier,
    plan: rawPlan,
    interval,
    from,
    declined,
    returnTo: urlReturnTo,
  } = Route.useSearch();

  const tier = "full" as const;
  const legacyLite = rawTier === "lite" || rawPlan === "lite" || from === "lite";
  const initialBilling = Route.useLoaderData();
  const [overview, setOverview] = useState<typeof Overview.Type>(initialBilling.overview);
  const [trialEligible, setTrialEligible] = useState<boolean | null>(initialBilling.trialEligible);
  const [effectiveReturnTo, setEffectiveReturnTo] = useState<string | null>(urlReturnTo ?? null);
  const [accepted, setAccepted] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [pending, setPending] = useState(false);
  const viewedRef = useRef(false);

  useEffect(() => {
    if (urlReturnTo) {
      setEffectiveReturnTo(urlReturnTo);
      IntentDrafts.savePendingReturn({ path: urlReturnTo, action: "enable_alerts" });

      return;
    }

    const pendingReturn = AuthPage.safeCheckoutReturn(IntentDrafts.readPendingReturn()?.path);

    if (pendingReturn) setEffectiveReturnTo(pendingReturn);
  }, [urlReturnTo]);

  useEffect(() => {
    if (viewedRef.current) return;

    viewedRef.current = true;
    recordBuyerEvent({
      event: "subscribe_viewed",
      properties: {
        tier,
        interval,
        overview,
      },
    });
  }, [interval, overview, tier]);

  async function retry() {
    setPending(true);
    const result = await refresh();

    if (result === "guest")
      window.location.assign(signIn({ tier, interval, returnTo: effectiveReturnTo, legacyLite }));
    else {
      setOverview(result.overview);
      setTrialEligible(result.trialEligible);
    }

    setPending(false);
  }

  const plan = plans[tier];
  const panel = "bg-card text-card-foreground rounded-xl border p-5 sm:p-6 shadow-xs";

  const button = buttonVariants({ size: "lg", className: "mt-4 w-full" });

  const stripe = overview === "stripe-checkout";

  const manage =
    overview === "active-lite" || overview === "active-full" || overview === "needs_attention";

  const subscribeUrl = new URL(
    AuthPage.subscribeHref({ tier, interval, returnTo: effectiveReturnTo }),
    AuthPage.site,
  );

  const [checkoutError, setCheckoutError] = useState<string | null>(
    declined === "prepaid" ? prepaidDeclined : null,
  );

  async function startCheckout() {
    if (!accepted) {
      setConsentError(true);
      document.querySelector<HTMLElement>('[data-slot="checkbox"]')?.focus();

      return;
    }

    setCheckoutError(null);
    const provider = stripe ? ("stripe" as const) : ("polar" as const);
    recordBuyerEvent({
      event: "checkout_started",
      properties: { tier, interval, provider, source: "subscribe_page" },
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
          ...(effectiveReturnTo ? { returnTo: effectiveReturnTo } : undefined),
        }),
        redirect: "error",
      });

      if (response.status === 401) {
        window.location.assign(signIn({ tier, interval, returnTo: effectiveReturnTo, legacyLite }));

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

  const eligibility = FullTrial.resolveEligibility({
    signedIn: true,
    overview,
    trialEligible,
  });

  const fullTrial = tier === "full" && eligibility === "confirmed";

  const displayedFeatures =
    tier === "full" && !fullTrial
      ? FullTrial.featuresFor("full", "ineligible")
      : FullTrial.featuresFor(tier, eligibility);

  const ctaLabel = FullTrial.subscribeCtaLabel(eligibility, stripe);

  return (
    <main className="mx-auto max-w-xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
      <h1 className="mb-1.5 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
        {`Get ${FullTrial.planLabel}`}
      </h1>
      <p className="text-ink-2 mb-5 text-sm">{FullTrial.subscribeLead(eligibility)}</p>
      {legacyLite && (
        <aside
          role="status"
          className="border-border bg-muted/60 text-foreground mb-4 rounded-xl border p-4 text-sm leading-relaxed"
        >
          <p className="font-medium">The Lite plan is no longer available for new sign-ups.</p>
          <p className="text-ink-2 mt-1 text-xs leading-relaxed sm:text-sm">
            Everything Lite included (every result, all power filters, and unlimited saved searches)
            is now included with {FullTrial.planLabel} (${plans.full.monthly}/mo or $
            {plans.full.annual}/yr, with a {FullTrial.FIRST_TIME_QUALIFIER}), and Free accounts now
            include 1 saved search. Nothing has been charged.{" "}
            <a
              href={
                effectiveReturnTo
                  ? "/pricing?returnTo=" + encodeURIComponent(effectiveReturnTo)
                  : "/pricing"
              }
              className="text-foreground font-medium underline underline-offset-4"
            >
              {`Compare Free and ${FullTrial.planLabel}`}
            </a>
          </p>
        </aside>
      )}
      {checkoutError && (
        <p
          role="alert"
          className="border-destructive/30 bg-destructive/10 dark:text-destructive mb-4 rounded-lg border p-3 text-sm text-red-700"
        >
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
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              {fullTrial && <Badge>{FullTrial.badgeLabel}</Badge>}
            </div>
            <a
              href={
                effectiveReturnTo
                  ? "/pricing?returnTo=" + encodeURIComponent(effectiveReturnTo)
                  : "/pricing"
              }
              className="text-ink-2 hover:text-foreground shrink-0 text-xs font-medium underline underline-offset-4"
            >
              Change plan
            </a>
          </div>
          <nav
            aria-label="Billing interval"
            className="bg-muted mt-4 grid grid-cols-2 gap-1 rounded-lg p-1 text-xs sm:text-sm"
          >
            <Link
              to="/subscribe"
              search={{
                tier,
                interval: "monthly",
                ...(legacyLite ? { from: "lite" as const } : undefined),
                ...(effectiveReturnTo ? { returnTo: effectiveReturnTo } : undefined),
              }}
              replace
              onClick={() =>
                recordBuyerEvent({
                  event: "billing_interval_toggled",
                  properties: { source_page: "subscribe", interval: "monthly" },
                })
              }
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
              search={{
                tier,
                interval: "annual",
                ...(legacyLite ? { from: "lite" as const } : undefined),
                ...(effectiveReturnTo ? { returnTo: effectiveReturnTo } : undefined),
              }}
              replace
              onClick={() =>
                recordBuyerEvent({
                  event: "billing_interval_toggled",
                  properties: { source_page: "subscribe", interval: "annual" },
                })
              }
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
          {fullTrial ? (
            <div className="mt-4">
              <p className="text-3xl font-semibold tracking-tight tabular-nums">$0 due today</p>
              <p className="text-ink-2 mt-1 text-sm tabular-nums">
                {interval === "annual"
                  ? `Then $${plan.annual}/year (${price(tier, interval).amount}/mo) after ${FullTrial.badgeLabel}. Cancel anytime.`
                  : `Then $${plan.monthly}/month after ${FullTrial.badgeLabel}. Cancel anytime.`}
              </p>
            </div>
          ) : (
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
          )}
          <ul className="mt-3.5 grid gap-x-4 gap-y-1.5 border-y py-3 text-xs sm:grid-cols-2 sm:text-sm">
            {displayedFeatures.map((feature) => (
              <li key={feature} className="flex items-start gap-2">
                <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="text-ink-2">{feature}</span>
              </li>
            ))}
          </ul>
          <p className="text-ink-2 mt-3.5 text-xs leading-relaxed">
            {fullTrial
              ? `First\u2011time subscribers will not be charged until the ${FullTrial.SEVEN_DAY} trial ends. Your subscription then renews automatically `
              : "Your subscription renews automatically "}
            {interval === "annual" ? "each year" : "each month"} until you cancel in Manage
            Subscription.{" "}
            {stripe
              ? "Billed by whisp labs LLC via Stripe; applicable taxes appear at checkout."
              : "Polar handles payment, taxes, billing, and payment-related refunds."}
          </p>
          <div
            className={
              "bg-muted/50 mt-4 flex items-start gap-3 rounded-lg border p-3.5 text-xs transition-colors sm:text-sm " +
              (consentError ? "border-destructive ring-destructive/20 ring-2" : "")
            }
          >
            <Checkbox
              id="subscribe-renewal-terms"
              checked={accepted}
              required
              aria-invalid={consentError || undefined}
              className="mt-0.5"
              onCheckedChange={(checked) => {
                const next = checked === true;
                setAccepted(next);

                if (next) setConsentError(false);
              }}
            />
            <label htmlFor="subscribe-renewal-terms" className="cursor-pointer leading-relaxed">
              I agree to the{" "}
              <a href="/terms" className="underline underline-offset-4">
                Terms of Service
              </a>{" "}
              and{" "}
              <a href="/privacy" className="underline underline-offset-4">
                Privacy Policy
              </a>
              , including the auto-renewal and cancellation terms above.
            </label>
          </div>
          {consentError && (
            <p role="alert" className="text-destructive mt-2 text-xs font-medium">
              Check the box above to confirm renewal terms and continue.
            </p>
          )}
          <button
            type="button"
            className={button}
            disabled={pending}
            aria-busy={pending}
            onClick={() => void startCheckout()}
          >
            {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            <span>{ctaLabel}</span>
            {pending && <span className="sr-only">Starting checkout</span>}
          </button>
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
