"use client";

import { Analytics } from "~/lib/analytics";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { AnalyticsEvents } from "~/lib/analytics-events";
import { signIn, signUp } from "~/lib/auth-client";
import { ReturnTo } from "~/lib/return-to";
import { TERMS_METADATA } from "~/lib/legal";
import { PLANS, planPrice } from "~/lib/plans";
import { subscriptionSelectionAfter } from "~/lib/subscription-selection";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { DiscordIcon } from "~/components/ui/icons";
import { AuthSwitchLink } from "./AuthSwitchLink";
import { PasswordVisibilityButton } from "./PasswordVisibilityButton";
import { AlertCircle } from "lucide-react";

export function SignUpForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDiscordLoading, setIsDiscordLoading] = useState(false);
  const [hasAcceptedTerms, setHasAcceptedTerms] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasAcceptedTerms) {
      setError("You must accept the Terms of Service to create an account.");
      return;
    }
    setError(null);
    setIsLoading(true);
    Analytics.capture(AnalyticsEvents.SIGN_UP_SUBMITTED, { method: "email" });

    try {
      const result = await signUp.email({
        name,
        email,
        password,
        termsVersion: TERMS_METADATA.version,
      });

      if (result.error) {
        Analytics.capture(AnalyticsEvents.SIGN_UP_FAILED, {
          method: "email",
          error: result.error.message ?? "unknown",
        });
        setError(result.error.message || "Failed to sign up");
      } else {
        Analytics.identify(result.data?.user?.id, {
          email: result.data?.user?.email,
          name: result.data?.user?.name,
        });
        Analytics.capture(AnalyticsEvents.SIGN_UP_SUCCEEDED, {
          method: "email",
        });
        router.push(ReturnTo.fromSearch(window.location.search));
        router.refresh();
      }
    } catch (err) {
      console.error("Sign up error:", err);
      Analytics.capture(AnalyticsEvents.SIGN_UP_FAILED, {
        method: "email",
        error: "unexpected",
      });
      setError("An unexpected error occurred");
    } finally {
      setIsLoading(false);
    }
  };

  const handleDiscordSignUp = async () => {
    if (!hasAcceptedTerms) {
      setError("You must accept the Terms of Service to create an account.");
      return;
    }
    setError(null);
    setIsDiscordLoading(true);
    Analytics.capture(AnalyticsEvents.DISCORD_SIGN_IN_INITIATED, {
      context: "sign_up",
    });

    try {
      await signIn.social({
        provider: "discord",
        callbackURL: ReturnTo.fromSearch(window.location.search),
        requestSignUp: true,
        additionalData: { termsVersion: TERMS_METADATA.version },
      });
    } catch (err) {
      console.error("Discord sign up error:", err);
      setError("An unexpected error occurred");
      setIsDiscordLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <Suspense fallback={null}>
        <NextCheckout />
      </Suspense>
      <div className="space-y-2">
        <Label htmlFor="name">Name</Label>
        <Input
          id="name"
          type="text"
          autoComplete="name"
          placeholder="Your name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          disabled={isLoading}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={isLoading}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="password">Password</Label>
        <div className="relative">
          <Input
            id="password"
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            placeholder="Create a password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            disabled={isLoading}
            className="pr-12"
          />
          <PasswordVisibilityButton
            visible={showPassword}
            onToggle={() => setShowPassword(!showPassword)}
          />
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="flex items-start gap-2">
        <Checkbox
          id="legal-acceptance"
          checked={hasAcceptedTerms}
          onCheckedChange={(checked) => setHasAcceptedTerms(checked === true)}
          disabled={isLoading || isDiscordLoading}
          required
        />
        <Label
          htmlFor="legal-acceptance"
          className="text-muted-foreground block leading-5 font-normal"
        >
          I agree to the{" "}
          <Link href="/terms" className="text-signal hover:underline">
            Terms of Service
          </Link>{" "}
          and acknowledge the{" "}
          <Link href="/privacy" className="text-signal hover:underline">
            Privacy Policy
          </Link>
          .
        </Label>
      </div>

      <Button
        type="submit"
        className="w-full"
        disabled={isLoading || isDiscordLoading || !hasAcceptedTerms}
      >
        {isLoading ? "Creating free account..." : "Create Free Account"}
      </Button>

      <Button
        type="button"
        variant="outline"
        className="w-full"
        onClick={handleDiscordSignUp}
        disabled={isLoading || isDiscordLoading || !hasAcceptedTerms}
      >
        <DiscordIcon className="mr-2 h-4 w-4" />
        {isDiscordLoading ? "Connecting..." : "Discord"}
      </Button>

      <div className="text-muted-foreground text-center text-sm">
        Search free with year and distance filters. Lite adds every result and
        saved searches; Full adds alerts.
      </div>

      <div className="text-muted-foreground text-center text-sm">
        Already have an account?{" "}
        <AuthSwitchLink route="sign-in">Sign in</AuthSwitchLink>
      </div>
    </form>
  );
}

/**
 * The paid plan whose checkout follows sign-up, when the visitor chose one
 * on /pricing, so a buyer who picked a plan does not read the free pitch as
 * a wrong turn. The page is prerendered for every query, so this reads the
 * return path in the browser.
 */
function NextCheckout() {
  const selection = subscriptionSelectionAfter(
    ReturnTo.parse(useSearchParams().get("returnTo")),
  );
  if (!selection) return null;
  const plan = PLANS[selection.tier].name;
  const price = planPrice(selection.tier, selection.interval);
  const per = selection.interval === "annual" ? "yr" : "mo";
  return (
    <p className="border-rule bg-paper-2 text-ink border px-3 py-2 text-sm">
      {`Next: ${plan} plan checkout ($${price}/${per})`}
    </p>
  );
}
