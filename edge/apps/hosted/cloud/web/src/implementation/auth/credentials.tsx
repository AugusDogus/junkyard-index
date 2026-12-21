import { plans } from "@junkyard-index/marketing/pricing-plans";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { useState, type FormEvent } from "react";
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
  readonly tier: "lite" | "full";
  readonly annual: boolean;
}

function parseCheckoutIntent(destination: string): CheckoutIntent | null {
  const url = new URL(destination, AuthPage.site);

  if (url.pathname !== "/subscribe") return null;

  const tiers = url.searchParams.getAll("tier");
  const intervals = url.searchParams.getAll("interval");

  return {
    tier: tiers.length === 1 && tiers[0] === "lite" ? "lite" : "full",
    annual: intervals.length === 1 && intervals[0] === "annual",
  };
}

function NextCheckout({
  intent,
  trialProof,
}: {
  readonly intent: CheckoutIntent | null;
  readonly trialProof: boolean;
}) {
  if (!intent) return null;

  const plan = intent.tier === "lite" ? plans.lite : plans.full;
  const priceLabel = `$${intent.annual ? plan.annual : plan.monthly}/${intent.annual ? "yr" : "mo"}`;

  if (trialProof && intent.tier === "full") {
    return (
      <p className="bg-muted text-foreground rounded-lg px-3 py-2 text-sm">
        {`Next: 7-day free trial on Full ($0 today, then ${priceLabel}, cancel anytime)`}
      </p>
    );
  }

  return (
    <p className="bg-muted text-foreground rounded-lg px-3 py-2 text-sm">
      {`Next: ${plan.name} plan checkout (${priceLabel})`}
    </p>
  );
}

export function Credentials({ page, destination, ready }: Props) {
  const signup = page === "sign-up";
  const { termsVersion } = AuthPage;
  const experiments = useExperiments();
  const trialProof = experiments.trial_proof_geo_v1 === "geo_proof_trial";
  const checkoutIntent = signup ? parseCheckoutIntent(destination) : null;
  const hasTrialIntent = checkoutIntent?.tier === "full";
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState<"email" | "discord" | null>(null);
  const [error, setError] = useState("");
  const blocked = !ready || pending !== null || (signup && !consent);

  async function email(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (blocked) return;
    const data = new FormData(event.currentTarget);
    const email = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");

    setPending("email");
    setError("");

    try {
      const client = credentialClient();

      const result = signup
        ? await client.signUp.email({
            email,
            password,
            name: String(data.get("name") ?? ""),
            termsVersion,
          })
        : await client.signIn.email({ email, password });

      if (result.error)
        setError(result.error.message || (signup ? "Failed to sign up" : "Failed to sign in"));
      else {
        if (signup) {
          recordBuyerEvent({
            event: "signup_completed",
            properties: {
              method: "email",
              has_trial_intent: hasTrialIntent,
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
    if (blocked) return;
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

      if (url) window.location.assign(url);
      else setError(result.error?.message || "Could not connect to Discord. Try again.");
    } catch {
      setError("An unexpected error occurred");
    } finally {
      setPending(null);
    }
  }

  return (
    <form method="post" onSubmit={email} className="flex flex-col gap-4">
      {signup && <NextCheckout intent={checkoutIntent} trialProof={trialProof} />}
      <fieldset disabled={!ready || pending !== null} className="flex flex-col gap-4">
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
          <div className="flex items-start gap-2">
            <input
              type="checkbox"
              id="legal-acceptance"
              checked={consent}
              onChange={(e) => setConsent(e.currentTarget.checked)}
              required
            />
            <label htmlFor="legal-acceptance">
              I agree to the <a href="/terms">Terms of Service</a> and acknowledge the{" "}
              <a href="/privacy">Privacy Policy</a>.
            </label>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" className="auth-action" disabled={blocked}>
          {signup
            ? pending === "email"
              ? "Creating account..."
              : trialProof && hasTrialIntent
                ? "Continue to 7-day free trial"
                : "Create Free Account"
            : pending === "email"
              ? "Signing in..."
              : "Sign in"}
        </button>
        <div className="auth-divider">or continue with</div>
        <button type="button" className="auth-secondary" disabled={blocked} onClick={discord}>
          <DiscordIcon className="size-4" />
          {pending === "discord" ? "Connecting..." : "Discord"}
        </button>
      </fieldset>
      <p className="text-muted-foreground text-center text-xs leading-relaxed text-pretty">
        {signup
          ? "Search free with year and distance filters. Lite adds every result and saved searches; Full adds alerts."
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
