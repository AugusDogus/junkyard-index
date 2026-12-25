import { Badge } from "@junkyard-index/marketing/ui/badge";
import { Button } from "@junkyard-index/marketing/ui/button";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@junkyard-index/marketing/ui/tabs";
import {
  BillingOverview,
  annualSavingsPercent,
  plans,
  price,
  type Interval,
} from "@junkyard-index/marketing/pricing-plans";
import {
  holdPendingDiscordSignup,
  recordBuyerEvent,
} from "@junkyard-index/marketing/record-buyer-event";
import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { Result, Schema } from "effect";
import { Check, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { credentialClient } from "../auth/client.ts";
import { DiscordIcon } from "../auth/discord-icon.tsx";
import type { BuyerPage } from "./guest-page.ts";

export type UpgradeTrigger =
  | { readonly kind: "locked_filter"; readonly facet: string }
  | { readonly kind: "filters_unlock" }
  | { readonly kind: "advanced_search" }
  | { readonly kind: "result_cap"; readonly remaining: number }
  | { readonly kind: "save_search"; readonly criteriaSummary?: string | undefined }
  | {
      readonly kind: "alert_cta";
      readonly surface: "search_zero" | "search_thin" | "search_saved";
      readonly returnTo?: string | undefined;
    };

type ModalBillingState =
  | { readonly kind: "guest" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly overview: BillingOverview;
      readonly trialEligible: boolean | null;
    };

const decodeOverview = Schema.decodeUnknownResult(BillingOverview);
const decodeCheckoutUrl = Schema.decodeUnknownResult(Schema.Struct({ url: Schema.NonEmptyString }));

const consentRequiredError =
  "Confirm the Terms of Service, Privacy Policy, and renewal terms to continue.";

const checkoutFailureError =
  "Could not start Stripe checkout. Retry below, or check your plan status.";

const inputClass =
  "border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 dark:bg-input/30 block h-9 w-full rounded-lg border px-3 text-sm shadow-xs outline-none transition-colors focus-visible:ring-3";

function parseTrialEligibleHeader(raw: string | null): boolean | null {
  if (raw === "true") return true;

  if (raw === "false") return false;

  return null;
}

export function resolveActiveUpgradeTrigger(input: {
  readonly upgradeTrigger: UpgradeTrigger | null;
  readonly advancedOpen: boolean;
  readonly saveSearchLocked: boolean;
  readonly paid: boolean;
  readonly confirmingPlan: boolean;
  readonly criteriaSummary: string;
}): UpgradeTrigger | null {
  if (input.upgradeTrigger) return input.upgradeTrigger;

  if (input.confirmingPlan || input.paid) return null;

  if (input.advancedOpen) return { kind: "advanced_search" };

  if (input.saveSearchLocked) {
    return { kind: "save_search", criteriaSummary: input.criteriaSummary };
  }

  return null;
}

export function upgradeModalHeading(trigger: UpgradeTrigger): string {
  switch (trigger.kind) {
    case "locked_filter":
      return `Unlock ${trigger.facet} & all filters`;
    case "filters_unlock":
      return "Unlock power filters & all results";
    case "advanced_search":
      return "Unlock Advanced search & all filters";
    case "result_cap":
      return trigger.remaining > 0
        ? `See all ${trigger.remaining.toLocaleString("en-US")} remaining results`
        : "Unlock every search result";
    case "save_search":
      return "Save unlimited searches & get alerts";
    case "alert_cta":
      return "Get daily vehicle arrival alerts";
  }
}

function priceSentence(tier: "full" | "lite", interval: Interval): string {
  const plan = plans[tier];

  return interval === "annual"
    ? `$${plan.annual}/yr (${price(tier, "annual").amount}/mo)`
    : `$${plan.monthly}/mo`;
}

export function upgradeModalCopy(input: {
  readonly tier: "full" | "lite";
  readonly interval: Interval;
  readonly signedIn: boolean;
  readonly overview: BillingOverview | null;
  readonly trialEligible: boolean | null;
  readonly sessionCreated: boolean;
}) {
  const sentence = priceSentence("full", input.interval);

  const confirmedTrial =
    input.signedIn && input.overview === "stripe-checkout" && input.trialEligible === true;

  const ineligibleReturning =
    input.signedIn && input.overview === "stripe-checkout" && input.trialEligible === false;

  const subline = confirmedTrial
    ? `Start a 7-day free trial on Full. $0 due today, then ${sentence}. Cancel anytime.`
    : ineligibleReturning
      ? `Full is ${sentence}. Cancel anytime from Manage Subscription.`
      : `Full is ${sentence} (7-day free trial for first-time subscribers). Cancel anytime.`;

  const ctaLabel = input.sessionCreated
    ? "Retry Stripe checkout"
    : confirmedTrial
      ? "Start 7-day free trial"
      : "Continue to Full checkout";

  const features = [
    "All power filters (Make, State, Yard, Color, Sources)",
    "Every search result & unlimited saved searches",
    "Daily email & Discord arrival alerts",
  ];

  return { confirmedTrial, ineligibleReturning, subline, ctaLabel, features };
}

export function UpgradeModal({
  trigger,
  viewer,
  returnTo,
  onClose,
}: {
  readonly trigger: UpgradeTrigger | null;
  readonly viewer: BuyerPage["viewer"] | undefined;
  readonly returnTo?: string | null | undefined;
  readonly onClose: () => void;
}) {
  const open = trigger !== null;
  const initiallySignedIn = Boolean(viewer && viewer !== "guest");
  const tier = "full" as const;
  const [interval, setInterval] = useState<Interval>("annual");
  const [authMode, setAuthMode] = useState<"sign-up" | "sign-in">("sign-up");
  const [showPassword, setShowPassword] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [pending, setPending] = useState<"checkout" | "discord" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionCreated, setSessionCreated] = useState(false);

  const [billingState, setBillingState] = useState<ModalBillingState>(() =>
    initiallySignedIn ? { kind: "loading" } : { kind: "guest" },
  );

  const checkboxRef = useRef<HTMLButtonElement>(null);
  const effectiveSignedIn = initiallySignedIn || sessionCreated;

  const checkoutReturnTo =
    AuthPage.safeCheckoutReturn(returnTo) ??
    ("location" in globalThis
      ? AuthPage.safeCheckoutReturn(window.location.pathname + window.location.search)
      : null);

  useEffect(() => {
    if (!trigger) return;

    setInterval("annual");
    setAuthMode("sign-up");
    setAccepted(false);
    setConsentError(false);
    setPending(null);
    setError(null);
    setSessionCreated(false);

    if (checkoutReturnTo) {
      IntentDrafts.savePendingReturn({
        path: checkoutReturnTo,
        action: trigger.kind === "alert_cta" ? "enable_alerts" : "save_search",
      });
    }

    recordBuyerEvent({
      event: "upgrade_modal_opened",
      properties: {
        trigger_feature: trigger.kind,
        viewer: viewer ?? "guest",
      },
    });
  }, [checkoutReturnTo, trigger, viewer]);

  useEffect(() => {
    if (!open) return;

    if (!initiallySignedIn) {
      setBillingState({ kind: "guest" });

      return;
    }

    const controller = new AbortController();
    setBillingState({ kind: "loading" });

    void fetch("/api/dashboard/billing-overview", {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (controller.signal.aborted) return;

        if (response.status === 401) {
          setBillingState({ kind: "guest" });

          return;
        }

        if (!response.ok) {
          setBillingState({ kind: "ready", overview: "unavailable", trialEligible: null });

          return;
        }

        const parsed = decodeOverview(await response.json());

        setBillingState({
          kind: "ready",
          overview: Result.isSuccess(parsed) ? parsed.success : "unavailable",
          trialEligible: parseTrialEligibleHeader(response.headers.get("x-jyi-trial-eligible")),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setBillingState({ kind: "ready", overview: "unavailable", trialEligible: null });
        }
      });

    return () => controller.abort();
  }, [open, initiallySignedIn]);

  if (!trigger) return null;

  const activeTrigger = trigger;
  const overview = billingState.kind === "ready" ? billingState.overview : null;
  const trialEligible = billingState.kind === "ready" ? billingState.trialEligible : null;
  const provider: "stripe" | "polar" = overview === "none" ? "polar" : "stripe";

  const manageExisting =
    overview === "active-lite" || overview === "active-full" || overview === "needs_attention";

  const checkoutPaused = overview === "checkout-paused";

  const copy = upgradeModalCopy({
    tier,
    interval,
    signedIn: effectiveSignedIn,
    overview,
    trialEligible,
    sessionCreated,
  });

  const savings = annualSavingsPercent(tier);

  function requireConsent(): boolean {
    if (accepted) return true;

    setConsentError(true);
    setError(consentRequiredError);
    checkboxRef.current?.focus();

    return false;
  }

  async function launchCheckout(activeProvider: "stripe" | "polar"): Promise<boolean> {
    recordBuyerEvent({
      event: "checkout_started",
      properties: {
        tier,
        interval,
        provider: activeProvider,
        source: "inline_modal",
      },
    });

    const response = await fetch("/api/dashboard/billing-checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tier,
        interval,
        provider: activeProvider,
        termsVersion: AuthPage.termsVersion,
        ...(checkoutReturnTo ? { returnTo: checkoutReturnTo } : undefined),
      }),
      redirect: "error",
    });

    if (response.status === 401) {
      setSessionCreated(false);
      setBillingState({ kind: "guest" });
      setError("Your session expired. Sign in below to continue to checkout.");

      return false;
    }

    if (!response.ok) {
      setError(
        sessionCreated
          ? "Account created, but Stripe checkout could not start. Retry below."
          : checkoutFailureError,
      );

      return false;
    }

    const parsed = decodeCheckoutUrl(await response.json());

    if (Result.isSuccess(parsed)) {
      window.location.assign(parsed.success.url);

      return true;
    }

    setError(checkoutFailureError);

    return false;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (pending !== null || !requireConsent()) return;

    setPending("checkout");
    setError(null);

    recordBuyerEvent({
      event: "trial_cta_clicked",
      properties: {
        source_page: "search_modal",
        tier,
        interval,
        cta_location: activeTrigger.kind,
      },
    });

    try {
      if (!effectiveSignedIn) {
        const client = credentialClient();

        const authResult =
          authMode === "sign-up"
            ? await client.signUp.email({
                email,
                password,
                name,
                termsVersion: AuthPage.termsVersion,
              })
            : await client.signIn.email({ email, password });

        if (authResult.error) {
          setError(
            authResult.error.message ||
              (authMode === "sign-up" ? "Could not create account." : "Could not sign in."),
          );

          return;
        }

        if (authMode === "sign-up") {
          recordBuyerEvent({
            event: "signup_completed",
            properties: {
              method: "email",
              has_trial_intent: tier === "full",
              source: "inline_modal",
            },
          });
        }

        setSessionCreated(true);
        await launchCheckout("stripe");

        return;
      }

      await launchCheckout(provider);
    } catch {
      setError(
        sessionCreated
          ? "Account created, but Stripe checkout could not start. Retry below."
          : checkoutFailureError,
      );
    } finally {
      setPending(null);
    }
  }

  async function handleDiscord() {
    if (pending !== null) return;

    if (authMode === "sign-up" && !requireConsent()) return;

    setPending("discord");
    setError(null);

    recordBuyerEvent({
      event: "trial_cta_clicked",
      properties: {
        source_page: "search_modal",
        tier,
        interval,
        cta_location: activeTrigger.kind,
      },
    });

    try {
      const client = credentialClient();
      const callbackURL = AuthPage.subscribeHref({ tier, interval, returnTo: checkoutReturnTo });

      const result = await client.signIn.social({
        provider: "discord",
        callbackURL,
        disableRedirect: true,
        requestSignUp: authMode === "sign-up",
        additionalData:
          authMode === "sign-up" ? { termsVersion: AuthPage.termsVersion } : undefined,
      });

      const url = AuthPage.discordAuthorization(result.data?.url);

      if (url) {
        if (authMode === "sign-up") {
          holdPendingDiscordSignup({
            hasTrialIntent: tier === "full",
            source: "inline_modal",
          });
        }

        window.location.assign(url);
      } else setError(result.error?.message || "Could not connect to Discord. Try again.");
    } catch {
      setError("Could not connect to Discord. Try again.");
    } finally {
      setPending(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-md">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{upgradeModalHeading(trigger)}</DialogTitle>
            {copy.confirmedTrial && <Badge>7-day free trial</Badge>}
          </div>
          <DialogDescription>{copy.subline}</DialogDescription>
        </DialogHeader>

        {manageExisting ? (
          <div className="flex flex-col gap-3">
            <p className="text-muted-foreground text-sm">
              {overview === "needs_attention"
                ? "Your subscription needs attention before features unlock."
                : "Your account already has an active subscription. Refresh to load your unlocked filters."}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              {overview === "needs_attention" ? (
                <a
                  href="/settings/billing"
                  className="bg-primary text-primary-foreground hover:bg-primary/85 inline-flex h-9 items-center justify-center rounded-lg px-4 text-sm font-medium"
                >
                  Manage Subscription
                </a>
              ) : (
                <Button type="button" onClick={() => window.location.reload()}>
                  Refresh search
                </Button>
              )}
            </DialogFooter>
          </div>
        ) : checkoutPaused ? (
          <div className="flex flex-col gap-3">
            <p className="text-muted-foreground text-sm">
              Checkout is temporarily paused. Your account and searches are unchanged.
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Close
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3">
            {trigger.kind === "save_search" && trigger.criteriaSummary && (
              <div className="bg-muted/50 rounded-lg border px-3 py-2 text-xs">
                <p className="text-muted-foreground font-medium">Current search</p>
                <p className="text-foreground mt-0.5 truncate">{trigger.criteriaSummary}</p>
              </div>
            )}

            <Tabs
              value={interval}
              onValueChange={(value) => {
                if (value === "monthly" || value === "annual") {
                  setInterval(value);
                  recordBuyerEvent({
                    event: "billing_interval_toggled",
                    properties: { source_page: "search_modal", interval: value },
                  });
                }
              }}
            >
              <TabsList
                aria-label="Billing interval"
                className="grid w-full grid-cols-2 items-stretch group-data-horizontal/tabs:h-auto"
              >
                <TabsTrigger
                  value="monthly"
                  className="h-full min-h-8 flex-wrap px-2 py-1 text-center text-xs leading-tight whitespace-normal"
                >
                  {`Monthly (${price(tier, "monthly").amount}/mo)`}
                </TabsTrigger>
                <TabsTrigger
                  value="annual"
                  className="h-full min-h-8 flex-wrap gap-x-1.5 gap-y-0.5 px-2 py-1 text-center text-xs leading-tight whitespace-normal"
                >
                  <span>{`Annual (${price(tier, "annual").amount}/mo)`}</span>
                  {savings > 0 && (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[0.6875rem]">
                      {`Save ${savings}%`}
                    </Badge>
                  )}
                </TabsTrigger>
              </TabsList>
            </Tabs>

            <ul className="flex flex-col gap-1.5 text-xs sm:text-sm">
              {copy.features.map((feature) => (
                <li key={feature} className="flex items-start gap-2">
                  <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="text-muted-foreground">{feature}</span>
                </li>
              ))}
            </ul>

            {!effectiveSignedIn && (
              <div className="flex flex-col gap-2.5 border-t pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-foreground text-xs font-medium">
                    {authMode === "sign-up" ? "Create account to continue" : "Sign in to continue"}
                  </p>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-4"
                    onClick={() => {
                      setAuthMode(authMode === "sign-up" ? "sign-in" : "sign-up");
                      setError(null);
                    }}
                  >
                    {authMode === "sign-up"
                      ? "Already have an account? Sign in"
                      : "Need an account? Sign up"}
                  </button>
                </div>

                <div className={authMode === "sign-up" ? "grid gap-2.5 sm:grid-cols-2" : ""}>
                  {authMode === "sign-up" && (
                    <div className="flex flex-col gap-1">
                      <label htmlFor="upgrade-name" className="text-xs font-medium">
                        Name
                      </label>
                      <input
                        id="upgrade-name"
                        name="name"
                        type="text"
                        autoComplete="name"
                        placeholder="Your name"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        className={inputClass}
                      />
                    </div>
                  )}

                  <div className="flex flex-col gap-1">
                    <label htmlFor="upgrade-email" className="text-xs font-medium">
                      Email
                    </label>
                    <input
                      id="upgrade-email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      placeholder="you@example.com"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className={inputClass}
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <label htmlFor="upgrade-password" className="text-xs font-medium">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="upgrade-password"
                      name="password"
                      type={showPassword ? "text" : "password"}
                      autoComplete={authMode === "sign-up" ? "new-password" : "current-password"}
                      placeholder={
                        authMode === "sign-up" ? "Create a password" : "Enter your password"
                      }
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className={inputClass + " pr-9"}
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      onClick={() => setShowPassword(!showPassword)}
                      className="text-muted-foreground hover:text-foreground absolute top-0 right-0 grid size-9 place-items-center"
                    >
                      {showPassword ? (
                        <EyeOff className="size-4" aria-hidden="true" />
                      ) : (
                        <Eye className="size-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  disabled={pending !== null}
                  aria-busy={pending === "discord"}
                  onClick={() => void handleDiscord()}
                >
                  {pending === "discord" ? (
                    <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <DiscordIcon className="size-4" />
                  )}
                  <span>Continue with Discord</span>
                  {pending === "discord" && <span className="sr-only">Connecting to Discord</span>}
                </Button>
              </div>
            )}

            <div
              className={
                "bg-muted/50 flex items-start gap-2.5 rounded-lg border p-3 text-xs transition-colors " +
                (consentError ? "border-destructive ring-destructive/20 ring-2" : "")
              }
            >
              <Checkbox
                ref={checkboxRef}
                id="upgrade-modal-terms"
                checked={accepted}
                aria-required="true"
                aria-invalid={consentError || undefined}
                className="mt-0.5"
                onCheckedChange={(checked) => {
                  const next = checked === true;
                  setAccepted(next);

                  if (next) {
                    setConsentError(false);

                    if (error === consentRequiredError) setError(null);
                  }
                }}
              />
              <label htmlFor="upgrade-modal-terms" className="cursor-pointer leading-relaxed">
                I agree to the{" "}
                <a href="/terms" className="text-foreground underline underline-offset-4">
                  Terms of Service
                </a>
                ,{" "}
                <a href="/privacy" className="text-foreground underline underline-offset-4">
                  Privacy Policy
                </a>
                , and auto-renewal ({priceSentence(tier, interval)}, cancel anytime).
              </label>
            </div>

            {error && (
              <p role="alert" className="text-destructive text-xs font-medium">
                {error}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" disabled={pending !== null} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending !== null} aria-busy={pending === "checkout"}>
                {pending === "checkout" && (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                )}
                <span>{copy.ctaLabel}</span>
                {pending === "checkout" && <span className="sr-only">Starting checkout</span>}
              </Button>
            </DialogFooter>

            <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
              {trigger.kind === "save_search" ? (
                effectiveSignedIn ? (
                  <a
                    href="/settings/searches"
                    className="hover:text-foreground underline underline-offset-4"
                  >
                    Manage your 1 free saved search
                  </a>
                ) : (
                  <a
                    href={
                      "/auth/sign-up?returnTo=" +
                      encodeURIComponent(
                        checkoutReturnTo && checkoutReturnTo.startsWith("/search")
                          ? checkoutReturnTo +
                              (checkoutReturnTo.includes("?") ? "&" : "?") +
                              "saveSearch=1"
                          : "/search?saveSearch=1",
                      )
                    }
                    className="hover:text-foreground underline underline-offset-4"
                  >
                    Or save 1 search free (no alerts)
                  </a>
                )
              ) : (
                <span>Free accounts include unlimited search and 1 saved search.</span>
              )}
              <a
                href={
                  checkoutReturnTo
                    ? "/pricing?returnTo=" + encodeURIComponent(checkoutReturnTo)
                    : "/pricing"
                }
                className="hover:text-foreground underline underline-offset-4"
              >
                Compare plans
              </a>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
