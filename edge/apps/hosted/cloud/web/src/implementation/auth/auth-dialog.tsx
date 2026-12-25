import { announceSignIn } from "@junkyard-index/marketing/header-account";
import { Button } from "@junkyard-index/marketing/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import {
  AuthFields,
  ConsentBox,
  continueWithDiscord,
  emptyAuthValues,
  signInWithEmail,
  type AuthMode,
} from "./auth-step.tsx";

const consentRequiredError = "Please accept the Terms of Service and Privacy Policy to continue.";

const DOUBLE_CLICK_MS = 600;

/** The second half of a double click lands on whatever the pop-up put under the finger. */
export const isRestOfOpeningClick = (
  { detail, timeStamp }: Pick<UIEvent, "detail" | "timeStamp">,
  openedAt: number,
) => detail > 1 && timeStamp - openedAt < DOUBLE_CLICK_MS;

/** Asks for an account in the middle of an action, which then goes on by itself. */
export function AuthDialog({
  title,
  description,
  finish,
  returnTo,
  onSignedIn,
  onLeave,
  onCancel,
}: {
  readonly title: string;
  readonly description: string;
  /** What happens next, as the end of "Create account and …", such as "publish". */
  readonly finish: string;
  /** Where Discord and the full sign-in page send the person back to. */
  readonly returnTo: string;
  /** Runs while the button still spins. The caller then closes the pop-up. */
  readonly onSignedIn: () => Promise<void>;
  /** Called right before signing in continues on another page. */
  readonly onLeave: () => void;
  readonly onCancel: () => void;
}) {
  const [mode, setMode] = useState<AuthMode>("sign-up");
  const [credentials, setCredentials] = useState(emptyAuthValues);
  const [accepted, setAccepted] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [pending, setPending] = useState<"email" | "discord" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const checkboxRef = useRef<HTMLButtonElement>(null);
  const signedInRef = useRef(false);
  const openedAtRef = useRef(0);
  const signingUp = mode === "sign-up";

  useEffect(() => {
    openedAtRef.current = performance.now();
  }, []);

  function hasConsent(): boolean {
    if (!signingUp || accepted) return true;

    setConsentError(true);
    setError(consentRequiredError);
    checkboxRef.current?.focus();

    return false;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (pending !== null || !hasConsent()) return;

    setPending("email");
    setError(null);

    try {
      const failure = await signInWithEmail(mode, credentials, false);

      if (failure !== null) setError(failure);
      else {
        signedInRef.current = true;
        announceSignIn();
        await onSignedIn();
      }
    } catch {
      setError("Could not reach the account service. Nothing was sent. Try again.");
    } finally {
      setPending(null);
    }
  }

  async function discord() {
    if (pending !== null || !hasConsent()) return;

    setPending("discord");
    setError(
      await continueWithDiscord(mode, {
        callbackURL: returnTo,
        errorCallbackURL: returnTo,
        hasTrialIntent: false,
        onLeave,
      }),
    );
    setPending(null);
  }

  return (
    <Dialog
      open
      onOpenChange={(open, { event }) => {
        // The second click of a double click lands outside the pop-up the first one opened.
        const doubleClick = event instanceof MouseEvent && event.detail > 1;

        if (!open && !doubleClick && pending !== "email") onCancel();
      }}
    >
      <DialogContent
        className="max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-md"
        onClickCapture={(event) => {
          if (!isRestOfOpeningClick(event, openedAtRef.current)) return;

          event.preventDefault();
          event.stopPropagation();
        }}
        // On touch, focusing a field would open the keyboard over the pop-up.
        initialFocus={() =>
          window.matchMedia("(pointer: coarse)").matches ||
          document.getElementById("auth-dialog-name")
        }
        // After signing in, the next step takes the focus. Closing gives it back to the button.
        finalFocus={() => !signedInRef.current}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
          <AuthFields
            idPrefix="auth-dialog"
            mode={mode}
            values={credentials}
            disabled={pending !== null}
            connecting={pending === "discord"}
            onModeChange={(next) => {
              setMode(next);
              setConsentError(false);
              setError(null);
            }}
            onChange={setCredentials}
            onDiscord={() => void discord()}
          />

          {signingUp && (
            <ConsentBox
              id="auth-dialog-terms"
              ref={checkboxRef}
              accepted={accepted}
              missing={consentError}
              onChange={(next) => {
                setAccepted(next);

                if (next) {
                  setConsentError(false);

                  if (error === consentRequiredError) setError(null);
                }
              }}
            >
              I agree to the{" "}
              <a href="/terms" target="_blank" className="text-foreground underline">
                Terms of Service
              </a>{" "}
              and acknowledge the{" "}
              <a href="/privacy" target="_blank" className="text-foreground underline">
                Privacy Policy
              </a>
              .
            </ConsentBox>
          )}

          {error && (
            <p role="alert" className="text-destructive text-xs font-medium">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending !== null} onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending !== null} aria-busy={pending === "email"}>
              {pending === "email" && (
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              )}
              <span>{`${signingUp ? "Create account" : "Sign in"} and ${finish}`}</span>
              {pending === "email" && (
                <span className="sr-only">{signingUp ? "Creating account" : "Signing in"}</span>
              )}
            </Button>
          </DialogFooter>

          <a
            href={AuthPage.href("sign-in", returnTo)}
            onClick={onLeave}
            className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-4"
          >
            Forgot your password? Open the full sign-in page
          </a>
        </form>
      </DialogContent>
    </Dialog>
  );
}
