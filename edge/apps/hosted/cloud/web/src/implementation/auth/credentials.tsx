import { plans } from "@junkyard-index/marketing/pricing-plans";
import {
  holdPendingDiscordSignIn,
  holdPendingDiscordSignup,
  recordBuyerEvent,
} from "@junkyard-index/marketing/record-buyer-event";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { useExperiments } from "../experiments.tsx";
import { credentialClient } from "./client.ts";
import { DiscordIcon } from "./discord-icon.tsx";
import { PasswordField } from "./password-field.tsx";

type Props = {
  readonly page: "sign-in" | "sign-up";
  readonly destination: string;
  readonly ready: boolean;
};

interface CheckoutIntent {
  readonly tier: "full";
  readonly annual: boolean;
  readonly legacyLite: boolean;
}

const consentRequiredError = "Please accept the Terms of Service and Privacy Policy to continue.";

function parseCheckoutIntent(destination: string): CheckoutIntent | null {
  const url = new URL(destination, AuthPage.site);

  if (url.pathname !== "/subscribe") return null;

  const tiers = url.searchParams.getAll("tier");
  const plansParam = url.searchParams.getAll("plan");
  const fromParam = url.searchParams.getAll("from");
  const intervals = url.searchParams.getAll("interval");

  const legacyLite =
    (tiers.length === 1 && tiers[0] === "lite") ||
    (plansParam.length === 1 && plansParam[0] === "lite") ||
    (fromParam.length === 1 && fromParam[0] === "lite");

  return {
    tier: "full",
    annual: intervals.length === 1 && intervals[0] === "annual",
    legacyLite,
  };
}

function NextCheckout({ intent }: { readonly intent: CheckoutIntent | null }) {
  if (!intent) return null;

  const plan = plans.full;
  const priceLabel = `$${intent.annual ? plan.annual : plan.monthly}/${intent.annual ? "yr" : "mo"}`;

  if (intent.legacyLite) {
    return (
      <p className="bg-muted text-foreground rounded-lg px-3 py-2 text-sm">
        Next: review Full plan options (Lite is closed to new sign-ups; Free includes 1 saved
        search)
      </p>
    );
  }

  return (
    <p className="bg-muted text-foreground rounded-lg px-3 py-2 text-sm">
      {`Next: Full plan checkout (${priceLabel}, 7-day free trial for first-time subscribers)`}
    </p>
  );
}

export function Credentials({ page, destination, ready }: Props) {
  const signup = page === "sign-up";
  const { termsVersion } = AuthPage;
  const experiments = useExperiments();
  const checkoutIntent = signup ? parseCheckoutIntent(destination) : null;
  const hasTrialIntent = checkoutIntent?.tier === "full";
  const [consent, setConsent] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [pending, setPending] = useState<"email" | "discord" | null>(null);
  const [error, setError] = useState("");
  const viewedRef = useRef(false);
  const unavailable = !ready || pending !== null;

  useEffect(() => {
    if (!signup || viewedRef.current) return;

    viewedRef.current = true;
    recordBuyerEvent({
      event: "signup_viewed",
      properties: {
        has_checkout_intent: checkoutIntent !== null,
        ...(checkoutIntent ? { tier: checkoutIntent.tier } : undefined),
        experiment_id: "trial_proof_geo_v1",
        variant: experiments.trial_proof_geo_v1,
      },
    });
  }, [checkoutIntent, experiments.trial_proof_geo_v1, signup]);

  function requireConsent(): boolean {
    if (!signup || consent) return true;

    setConsentError(true);
    setError(consentRequiredError);
    document.querySelector<HTMLElement>('.auth-card [data-slot="checkbox"]')?.focus();

    return false;
  }

  async function email(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (unavailable || !requireConsent()) return;
    const data = new FormData(event.currentTarget);
    const emailAddress = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");

    setPending("email");
    setError("");

    try {
      const client = credentialClient();

      const result = signup
        ? await client.signUp.email({
            email: emailAddress,
            password,
            name: String(data.get("name") ?? ""),
            termsVersion,
          })
        : await client.signIn.email({ email: emailAddress, password });

      if (result.error)
        setError(result.error.message || (signup ? "Failed to sign up" : "Failed to sign in"));
      else {
        if (signup) {
          recordBuyerEvent({
            event: "signup_completed",
            properties: {
              method: "email",
              has_trial_intent: hasTrialIntent,
              source: "auth_page",
              experiment_id: "trial_proof_geo_v1",
              variant: experiments.trial_proof_geo_v1,
            },
          });
        } else {
          recordBuyerEvent({
            event: "sign_in_completed",
            properties: {
              method: "email",
              source: "auth_page",
              experiment_id: "trial_proof_geo_v1",
              variant: experiments.trial_proof_geo_v1,
            },
          });
        }

        window.location.assign(destination.startsWith("/auth/") ? "/search" : destination);
      }
    } catch {
      setError("An unexpected error occurred");
    } finally {
      setPending(null);
    }
  }

  async function discord() {
    if (unavailable || !requireConsent()) return;
    setPending("discord");
    setError("");

    try {
      const client = credentialClient();

      const result = await client.signIn.social({
        provider: "discord",
        callbackURL: destination,
        disableRedirect: true,
        requestSignUp: signup,
        additionalData: signup ? { termsVersion } : undefined,
      });

      const url = AuthPage.discordAuthorization(result.data?.url);

      if (url) {
        if (signup) {
          holdPendingDiscordSignup({
            hasTrialIntent,
            source: "auth_page",
          });
        } else {
          holdPendingDiscordSignIn({
            source: "auth_page",
          });
        }

        window.location.assign(url);
      } else setError(result.error?.message || "Could not connect to Discord. Try again.");
    } catch {
      setError("An unexpected error occurred");
    } finally {
      setPending(null);
    }
  }

  const submitLabel = signup
    ? hasTrialIntent
      ? checkoutIntent?.legacyLite
        ? "Continue to plan options"
        : "Continue to Full checkout"
      : "Create Free Account"
    : "Sign in";

  return (
    <form method="post" onSubmit={email} className="flex flex-col gap-4">
      {signup && <NextCheckout intent={checkoutIntent} />}
      <fieldset disabled={unavailable} className="flex flex-col gap-4">
        {signup && (
          <div>
            <label htmlFor="name">Name</label>
            <input
              name="name"
              id="name"
              type="text"
              placeholder="Your name"
              autoComplete="name"
              required
            />
          </div>
        )}
        <div>
          <label htmlFor="email">Email</label>
          <input
            name="email"
            id="email"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            required
          />
        </div>
        <PasswordField
          id="password"
          label="Password"
          placeholder={signup ? "Create a password" : "Enter your password"}
          current={!signup}
          forgot={signup ? undefined : AuthPage.href("forgot-password", destination)}
        />
        {signup && (
          <div className="flex items-start gap-2.5">
            <Checkbox
              id="legal-acceptance"
              checked={consent}
              required
              aria-invalid={consentError || undefined}
              className="mt-0.5"
              onCheckedChange={(checked) => {
                const next = checked === true;
                setConsent(next);

                if (next) {
                  setConsentError(false);

                  if (error === consentRequiredError) setError("");
                }
              }}
            />
            <label htmlFor="legal-acceptance">
              I agree to the <a href="/terms">Terms of Service</a> and acknowledge the{" "}
              <a href="/privacy">Privacy Policy</a>.
            </label>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <button
          type="submit"
          className="auth-action"
          disabled={unavailable}
          aria-busy={pending === "email"}
        >
          {pending === "email" && (
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          )}
          <span>{submitLabel}</span>
          {pending === "email" && (
            <span className="sr-only">{signup ? "Creating account" : "Signing in"}</span>
          )}
        </button>
        <div className="auth-divider">or continue with</div>
        <button
          type="button"
          className="auth-secondary"
          disabled={unavailable}
          aria-busy={pending === "discord"}
          onClick={discord}
        >
          {pending === "discord" ? (
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <DiscordIcon className="size-4" />
          )}
          <span>Discord</span>
          {pending === "discord" && <span className="sr-only">Connecting to Discord</span>}
        </button>
      </fieldset>
      <p className="text-muted-foreground text-center text-xs leading-relaxed text-pretty">
        {signup
          ? "Search free with year and distance filters plus 1 saved search. Full adds every result, power filters, unlimited saved searches, and alerts."
          : "Your saved searches and inventory tracking pick up where you left off."}
      </p>
      <p className="text-muted-foreground text-center text-sm">
        {signup ? "Already have an account? " : "Don't have an account? "}
        <a href={AuthPage.href(signup ? "sign-in" : "sign-up", destination)}>
          {signup ? "Sign in" : "Sign up"}
        </a>
      </p>
    </form>
  );
}
