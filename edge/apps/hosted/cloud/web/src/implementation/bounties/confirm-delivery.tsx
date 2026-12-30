import { Button } from "@junkyard-index/marketing/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useState } from "react";

/** Pays the puller, which cannot be undone, so it always asks once more and names who gets what. */
export function ConfirmDelivery({
  puller,
  total,
  payout,
  pickup,
  busy,
  error,
  onConfirm,
}: {
  readonly puller: string;
  readonly total: string;
  readonly payout: string;
  readonly pickup: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);

  return (
    <>
      <button
        type="button"
        disabled={busy}
        className="bounties-btn bounties-btn-primary bounties-btn-touch"
        onClick={() => setAsking(true)}
      >
        <CheckCircle2 aria-hidden="true" className="size-4" />
        {pickup ? "I have the part" : "Confirm delivery"}
      </button>
      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">
              Pay {puller} {payout}?
            </DialogTitle>
            <DialogDescription className="wrap-anywhere">
              Only do this once you have the part and it is right. We release the {total} you paid:{" "}
              {payout} goes to {puller} and the rest is our fee. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {error !== null && (
            <div role="alert" className="bounty-alert bounty-alert-error">
              {error}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              disabled={busy}
              onClick={() => setAsking(false)}
            >
              Not yet
            </Button>
            <Button
              type="button"
              className="min-h-11 sm:min-h-9"
              disabled={busy}
              aria-busy={busy}
              onClick={onConfirm}
            >
              {busy && <Loader2 aria-hidden="true" className="animate-spin" />}
              Pay {payout}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
