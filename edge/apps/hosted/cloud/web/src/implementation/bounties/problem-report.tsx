import {
  problemReasons,
  type BountyStatus,
  type DeliveryMethod,
  type ProblemReason,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Button } from "@junkyard-index/marketing/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import { Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { sendBountyCommand } from "./client.ts";

type Viewer = "buyer" | "puller";

const reasonLabels = (viewer: Viewer, other: string): Readonly<Record<ProblemReason, string>> => ({
  never_arrived: "The part never arrived",
  wrong_or_damaged: "It is the wrong part, or damaged",
  no_answer: `${other} does not answer`,
  cannot_pull: "I cannot pull the part",
  not_confirmed: `${other} has the part but has not confirmed`,
  other: "Something else",
});

/** What happens to the money while we look. Each line must stay true to what the server allows. */
function moneyWhileWeLook(viewer: Viewer, status: BountyStatus, disputed: boolean): string {
  if (disputed)
    return viewer === "buyer"
      ? "Your bank questioned this payment, so what happens to the money depends on them too."
      : "The buyer’s bank questioned this payment, so we cannot pay you until that is settled.";

  if (viewer === "buyer")
    return status === "claimed"
      ? "We keep holding your money while we look. You can still cancel for a full refund."
      : "We keep holding your money while we look, as long as you do not confirm.";

  return status === "claimed"
    ? "The payment stays held while we look. Until your photo is up, the buyer can still cancel."
    : "The payment stays held while we look, unless the buyer confirms and you are paid.";
}

interface Report {
  readonly requestId: string;
  readonly reason: ProblemReason;
  readonly details: string | undefined;
}

/** Trying again with the same words keeps the ID, so it counts once. Changed words are a new report. */
export const nextReport = (
  last: Report | null,
  reason: ProblemReason,
  details: string | undefined,
): Report =>
  last?.reason === reason && last.details === details
    ? last
    : { requestId: crypto.randomUUID(), reason, details };

const REPLY = "A person reads this and replies to the email on your account.";

/** A quiet way to tell us that a paid deal has gone wrong. */
export function ProblemReport({
  bountyId,
  viewer,
  other,
  status,
  delivery,
  reported,
  disputed,
  onSent,
}: {
  readonly bountyId: string;
  readonly viewer: Viewer;
  /** The other person's name. */
  readonly other: string;
  readonly status: BountyStatus;
  readonly delivery: DeliveryMethod;
  /** They told us before, and we are still looking. */
  readonly reported: boolean;
  /** The buyer's bank questioned the payment. */
  readonly disputed: boolean;
  readonly onSent: () => Promise<void>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ProblemReason | null>(null);
  const [details, setDetails] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"writing" | "sending" | "sent">("writing");
  // Kept until it is sent, so trying again after a lost answer cannot report twice.
  const unsent = useRef<Report | null>(null);
  const firstReason = useRef<HTMLInputElement>(null);

  const labels = reasonLabels(viewer, other);
  const sending = step === "sending";

  const send = async () => {
    if (sending) return;

    if (reason === null) {
      setError("Choose what is wrong first.");
      firstReason.current?.focus();

      return;
    }

    setStep("sending");
    setError(null);
    unsent.current = nextReport(unsent.current, reason, details.trim() || undefined);

    const result = await sendBountyCommand({
      action: "report_problem",
      bountyId,
      ...unsent.current,
    });

    if (!result.ok) {
      setStep("writing");
      setError(
        result.answered
          ? result.error
          : "We cannot tell if this was sent. Check your signal and send it again. Your text is still here, and it only counts once.",
      );

      return;
    }

    unsent.current = null;
    setStep("sent");
    await onSent();
  };

  const change = (next: boolean) => {
    if (sending) return;

    setOpen(next);

    if (next && step === "sent") {
      setStep("writing");
      setReason(null);
      setDetails("");
    }
  };

  return (
    <div className="problem">
      {reported && (
        <p className="handoff-lead">
          <strong className="text-foreground">You told us something is wrong.</strong> {REPLY}{" "}
          {moneyWhileWeLook(viewer, status, disputed)}
        </p>
      )}
      <button type="button" className="quiet-action" onClick={() => change(true)}>
        {reported ? "Tell us more" : "Something is wrong"}
      </button>

      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain sm:max-w-md">
          {step === "sent" ? (
            <>
              <DialogHeader>
                <DialogTitle>We got it</DialogTitle>
                <DialogDescription className="wrap-anywhere">
                  {REPLY} {moneyWhileWeLook(viewer, status, disputed)} {other} has not been told.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => change(false)}>
                  Done
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <DialogHeader>
                <DialogTitle>What is wrong?</DialogTitle>
                <DialogDescription className="wrap-anywhere">
                  This goes to us. {other} does not see it.
                </DialogDescription>
              </DialogHeader>

              <fieldset className="bounty-choice" disabled={sending}>
                <legend className="sr-only">What is wrong?</legend>
                <div className="problem-reasons">
                  {problemReasons(viewer, status, delivery).map((value, index) => (
                    <label key={value} className="bounty-choice-option">
                      <input
                        ref={index === 0 ? firstReason : undefined}
                        type="radio"
                        name={`${id}-reason`}
                        value={value}
                        checked={reason === value}
                        aria-describedby={error === null ? undefined : `${id}-error`}
                        onChange={() => {
                          setReason(value);
                          setError(null);
                        }}
                      />
                      <span className="wrap-anywhere">{labels[value]}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="bounty-field">
                <label htmlFor={`${id}-details`}>What happened? (optional)</label>
                <textarea
                  id={`${id}-details`}
                  rows={3}
                  maxLength={1000}
                  readOnly={sending}
                  className="bounties-textarea"
                  value={details}
                  onChange={(event) => setDetails(event.target.value)}
                />
              </div>

              {error !== null && (
                <div id={`${id}-error`} role="alert" className="bounty-alert bounty-alert-error">
                  {error}
                </div>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={sending}
                  onClick={() => change(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  className="min-h-11 sm:min-h-9"
                  aria-disabled={sending}
                  aria-busy={sending}
                >
                  {sending && <Loader2 aria-hidden="true" className="animate-spin" />}
                  Send to us
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
