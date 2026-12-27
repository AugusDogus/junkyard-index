import {
  holdPendingDiscordSignIn,
  holdPendingDiscordSignup,
  recordBuyerEvent,
} from "@junkyard-index/marketing/record-buyer-event";
import { Button } from "@junkyard-index/marketing/ui/button";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useState, type ReactNode, type Ref } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { credentialClient } from "./client.ts";
import { DiscordIcon } from "./discord-icon.tsx";

export type AuthMode = "sign-up" | "sign-in";

export interface AuthValues {
  readonly name: string;
  readonly email: string;
  readonly password: string;
}

export const emptyAuthValues: AuthValues = { name: "", email: "", password: "" };

/** Uses the email local-part as a default display name when signup omits the name field. */
export function deriveNameFromEmail(email: string): string {
  const local = email.trim().split("@")[0]?.trim() ?? "";

  return local.length > 0 ? local : "Member";
}

const inputClass =
  "border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 dark:bg-input/30 block h-9 w-full rounded-lg border px-3 text-sm shadow-xs outline-none transition-colors focus-visible:ring-3";

/** Signs in or up without leaving the page. Returns what to tell the person when it fails. */
export async function signInWithEmail(
  mode: AuthMode,
  { name, email, password }: AuthValues,
  hasTrialIntent: boolean,
): Promise<string | null> {
  const client = credentialClient();
  const resolvedName = name.trim() || deriveNameFromEmail(email);

  const result =
    mode === "sign-up"
      ? await client.signUp.email({
          email,
          password,
          name: resolvedName,
          termsVersion: AuthPage.termsVersion,
        })
      : await client.signIn.email({ email, password });

  if (result.error)
    return (
      result.error.message ||
      (mode === "sign-up" ? "Could not create account." : "Could not sign in.")
    );

  if (mode === "sign-up") {
    recordBuyerEvent({
      event: "signup_completed",
      properties: { method: "email", has_trial_intent: hasTrialIntent, source: "inline_modal" },
    });
  } else {
    recordBuyerEvent({
      event: "sign_in_completed",
      properties: { method: "email", source: "inline_modal" },
    });
  }

  return null;
}

/** Sends the person to Discord. Returns what to tell them when that is not possible. */
export async function continueWithDiscord(
  mode: AuthMode,
  options: {
    readonly callbackURL: string;
    readonly errorCallbackURL?: string | undefined;
    readonly hasTrialIntent: boolean;
    readonly onLeave?: (() => void) | undefined;
  },
): Promise<string | null> {
  try {
    const result = await credentialClient().signIn.social({
      provider: "discord",
      callbackURL: options.callbackURL,
      ...(options.errorCallbackURL ? { errorCallbackURL: options.errorCallbackURL } : undefined),
      disableRedirect: true,
      requestSignUp: mode === "sign-up",
      additionalData: mode === "sign-up" ? { termsVersion: AuthPage.termsVersion } : undefined,
    });

    const url = AuthPage.discordAuthorization(result.data?.url);

    if (!url) return result.error?.message || "Could not connect to Discord. Try again.";

    if (mode === "sign-up")
      holdPendingDiscordSignup({ hasTrialIntent: options.hasTrialIntent, source: "inline_modal" });
    else holdPendingDiscordSignIn({ source: "inline_modal" });

    options.onLeave?.();
    window.location.assign(url);

    return null;
  } catch {
    return "Could not connect to Discord. Try again.";
  }
}

/** The account part of a pop-up form: name, email, password and Discord. */
export function AuthFields({
  idPrefix,
  mode,
  values,
  disabled,
  connecting,
  onModeChange,
  onChange,
  onDiscord,
}: {
  readonly idPrefix: string;
  readonly mode: AuthMode;
  readonly values: AuthValues;
  readonly disabled: boolean;
  /** Waiting for Discord's address. */
  readonly connecting: boolean;
  readonly onModeChange: (mode: AuthMode) => void;
  readonly onChange: (values: AuthValues) => void;
  readonly onDiscord: () => void;
}) {
  const signingUp = mode === "sign-up";
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="flex flex-col gap-2.5 border-t pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-foreground text-xs font-medium">
          {signingUp ? "Create account to continue" : "Sign in to continue"}
        </p>
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground shrink-0 text-xs whitespace-nowrap underline underline-offset-4"
          onClick={() => {
            onModeChange(signingUp ? "sign-in" : "sign-up");
          }}
        >
          {signingUp ? "Sign in instead" : "Sign up instead"}
        </button>
      </div>

      <div className={signingUp ? "grid gap-2.5 sm:grid-cols-2" : ""}>
        {signingUp && (
          <div className="flex flex-col gap-1">
            <label htmlFor={`${idPrefix}-name`} className="text-xs font-medium">
              Name
            </label>
            <input
              id={`${idPrefix}-name`}
              name="name"
              type="text"
              autoComplete="name"
              placeholder="Your name"
              required
              value={values.name}
              onChange={(e) => onChange({ ...values, name: e.target.value })}
              className={inputClass}
            />
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label htmlFor={`${idPrefix}-email`} className="text-xs font-medium">
            Email
          </label>
          <input
            id={`${idPrefix}-email`}
            name="email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            required
            value={values.email}
            onChange={(e) => onChange({ ...values, email: e.target.value })}
            className={inputClass}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${idPrefix}-password`} className="text-xs font-medium">
          Password
        </label>
        <div className="relative">
          <input
            id={`${idPrefix}-password`}
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete={signingUp ? "new-password" : "current-password"}
            placeholder={signingUp ? "Create a password" : "Enter your password"}
            required
            value={values.password}
            onChange={(e) => onChange({ ...values, password: e.target.value })}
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
        disabled={disabled}
        aria-busy={connecting}
        onClick={() => onDiscord()}
      >
        {connecting ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        ) : (
          <DiscordIcon className="size-4" />
        )}
        <span>Continue with Discord</span>
        {connecting && <span className="sr-only">Connecting to Discord</span>}
      </Button>
    </div>
  );
}

/** Centered modal account step: Discord first, thin "or" divider, then email and password (no name field). */
export function CenteredAuthFields({
  idPrefix,
  mode,
  values,
  disabled,
  connecting,
  onChange,
  onDiscord,
}: {
  readonly idPrefix: string;
  readonly mode: AuthMode;
  readonly values: AuthValues;
  readonly disabled: boolean;
  readonly connecting: boolean;
  readonly onChange: (values: AuthValues) => void;
  readonly onDiscord: () => void;
}) {
  const signingUp = mode === "sign-up";
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="flex flex-col gap-2.5">
      <Button
        type="button"
        variant="outline"
        className="w-full transition-transform duration-150 ease-out active:scale-[0.98]"
        disabled={disabled}
        aria-busy={connecting}
        onClick={() => onDiscord()}
      >
        {connecting ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        ) : (
          <DiscordIcon className="size-4" />
        )}
        <span>Continue with Discord</span>
        {connecting && <span className="sr-only">Connecting to Discord</span>}
      </Button>

      <div className="flex items-center gap-3" aria-hidden="true">
        <span className="bg-border h-px flex-1" />
        <span className="text-muted-foreground text-xs">or</span>
        <span className="bg-border h-px flex-1" />
      </div>

      <div className="flex flex-col gap-1 text-left">
        <label htmlFor={`${idPrefix}-email`} className="text-xs font-medium">
          Email
        </label>
        <input
          id={`${idPrefix}-email`}
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          required
          value={values.email}
          onChange={(e) => onChange({ ...values, email: e.target.value })}
          className={inputClass}
        />
      </div>

      <div className="flex flex-col gap-1 text-left">
        <label htmlFor={`${idPrefix}-password`} className="text-xs font-medium">
          Password
        </label>
        <div className="relative">
          <input
            id={`${idPrefix}-password`}
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete={signingUp ? "new-password" : "current-password"}
            placeholder={signingUp ? "Create a password" : "Enter your password"}
            required
            value={values.password}
            onChange={(e) => onChange({ ...values, password: e.target.value })}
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
    </div>
  );
}

export function ConsentBox({
  id,
  accepted,
  missing,
  ref,
  onChange,
  children,
}: {
  readonly id: string;
  readonly accepted: boolean;
  /** The person tried to go on without accepting. */
  readonly missing: boolean;
  readonly ref: Ref<HTMLButtonElement>;
  readonly onChange: (accepted: boolean) => void;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={
        "bg-muted/50 flex items-start gap-2.5 rounded-lg border p-3 text-xs transition-colors " +
        (missing ? "border-destructive ring-destructive/20 ring-2" : "")
      }
    >
      <Checkbox
        ref={ref}
        id={id}
        checked={accepted}
        aria-required="true"
        aria-invalid={missing || undefined}
        className="mt-0.5"
        onCheckedChange={(checked) => onChange(checked === true)}
      />
      <label htmlFor={id} className="cursor-pointer leading-relaxed">
        {children}
      </label>
    </div>
  );
}
