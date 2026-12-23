import { LoaderCircle } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { credentialClient } from "./client.ts";
import { PasswordField } from "./password-field.tsx";

export function Recovery({
  reset,
  token,
  ready,
  destination,
}: {
  readonly reset: boolean;
  readonly token: string | null;
  readonly ready: boolean;
  readonly destination: string;
}) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const signin = AuthPage.href("sign-in", destination);

  useEffect(() => {
    if (!reset || !sent) return;
    const timer = window.setTimeout(() => window.location.replace(signin), 2000);

    return () => window.clearTimeout(timer);
  }, [reset, sent, signin]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!ready || busy) return;
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get("password") ?? "");

    if (reset && password !== fields.get("confirmPassword"))
      return setError("Passwords do not match");

    if (reset && password.length < 8) return setError("Password must be at least 8 characters");
    setBusy(true);
    setError("");

    try {
      const client = credentialClient();

      const result = reset
        ? await client.resetPassword({ newPassword: password, token: token ?? "" })
        : await client.requestPasswordReset({
            email: String(fields.get("email") ?? ""),
            redirectTo: AuthPage.href("reset-password", destination),
          });

      if (result.error)
        setError(
          result.error.message ||
            (reset ? "Failed to reset password" : "Failed to send reset email"),
        );
      else setSent(true);
    } catch {
      setError("An unexpected error occurred");
    } finally {
      setBusy(false);
    }
  }

  if (reset && !token)
    return (
      <div className="flex flex-col gap-4">
        <p role="alert">
          Invalid or missing reset token. Please request a new password reset link.
        </p>
        <a href={AuthPage.href("forgot-password", destination)}>Request new reset link</a>
      </div>
    );

  if (sent)
    return (
      <div className="flex flex-col gap-4">
        <p role="status">
          {reset
            ? "Your password has been reset. Returning to sign in."
            : "If an account exists with that email, you'll receive a password reset link shortly. Check your inbox and spam folder."}
        </p>
        {!reset && <a href={signin}>Back to sign in</a>}
      </div>
    );

  return (
    <form method="post" onSubmit={submit}>
      <fieldset disabled={!ready || busy} className="flex flex-col gap-4">
        {reset ? (
          <>
            <PasswordField id="password" label="New Password" placeholder="Enter new password" />
            <PasswordField
              id="confirmPassword"
              label="Confirm Password"
              placeholder="Confirm new password"
            />
          </>
        ) : (
          <div>
            <label htmlFor="email">Email</label>
            <input
              name="email"
              id="email"
              type="email"
              autoComplete="email"
              required
              placeholder="john.doe@gmail.com"
            />
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" className="auth-action" aria-busy={busy}>
          {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
          <span>{reset ? "Reset Password" : "Send Reset Link"}</span>
          {busy && <span className="sr-only">{reset ? "Resetting password" : "Sending link"}</span>}
        </button>
      </fieldset>
      <p className="text-muted-foreground mt-4 text-center text-sm">
        {reset && "Remember your password? "}
        <a href={signin}>{reset ? "Sign in" : "Back to sign in"}</a>
      </p>
    </form>
  );
}
