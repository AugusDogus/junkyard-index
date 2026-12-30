import {
  sameTerms,
  type BountySummary,
  type BountyTerms,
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
import { TermsNotice, useCurrentTerms } from "./current-terms.tsx";
import { isFreightSizePart } from "./freight-size.ts";
import {
  TermsFields,
  termsOf,
  TermsTotal,
  validateTerms,
  type TermsDraft,
} from "./terms-fields.tsx";

const OFFERS_MADE =
  "Offers are made on your current price and delivery, so those cannot change now.";

const draftOf = (bounty: BountyTerms): TermsDraft => ({
  deliveryPreference: bounty.deliveryPreference,
  bountyDollars: String(bounty.bountyCents / 100),
  shippingDollars: String(bounty.shippingCents / 100),
});

/** Mounted each time it opens, so it starts from what the request says then. */
function ChangeForm({
  bounty,
  onSaving,
  onSaved,
  onFailed,
  onRefresh,
  onClose,
}: {
  readonly bounty: BountySummary;
  readonly onSaving: (saving: boolean) => void;
  readonly onSaved: () => void;
  readonly onFailed: (message: string | null) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(() => draftOf(bounty));

  const [errors, setErrors] = useState<
    Partial<Record<"bountyDollars" | "shippingDollars", string>>
  >({});

  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** We never heard whether the last try was saved. */
  const unsure = useRef(false);
  const offerRef = useRef<HTMLInputElement>(null);
  const shippingRef = useRef<HTMLInputElement>(null);

  const terms = useCurrentTerms(bounty, (before, now) => {
    if (unsure.current && sameTerms(now, termsOf(draft))) {
      onSaved();

      return;
    }

    // What the buyer did not touch follows the request.
    const [was, is] = [draftOf(before), draftOf(now)];

    const follow = <T,>(typed: T, old: T, current: T) => (typed === old ? current : typed);

    setDraft((typed) => ({
      deliveryPreference: follow(
        typed.deliveryPreference,
        was.deliveryPreference,
        is.deliveryPreference,
      ),
      bountyDollars: follow(typed.bountyDollars, was.bountyDollars, is.bountyDollars),
      shippingDollars: follow(typed.shippingDollars, was.shippingDollars, is.shippingDollars),
    }));
  });

  const working = (now: boolean) => {
    setSaving(now);
    onSaving(now);
  };

  const save = async () => {
    if (saving || terms.mustLook()) return;

    const wrong = validateTerms(draft);
    setErrors(Object.fromEntries(wrong.map(({ field, message }) => [field, message])));

    if (wrong[0]) {
      (wrong[0].field === "bountyDollars" ? offerRef : shippingRef).current?.focus();

      return;
    }

    const wanted = termsOf(draft);

    if (sameTerms(wanted, terms.now)) {
      onClose();

      return;
    }

    working(true);
    setFailure(null);
    onFailed(null);

    const result = await sendBountyCommand({
      action: "change_terms",
      bountyId: bounty.id,
      ...wanted,
      seenTerms: terms.now,
    });

    if (result.ok) {
      working(false);
      onSaved();

      return;
    }

    unsure.current = !result.answered;

    const message = result.answered
      ? result.error
      : "We cannot tell if this was saved. Check your signal and save it again.";

    setFailure(message);
    // The card keeps it for when the request closed meanwhile, which takes this form away.
    onFailed(message);
    await onRefresh();
    working(false);
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">Change price or delivery</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {bounty.partName}. You can change this until someone makes an offer.
        </DialogDescription>
      </DialogHeader>
      {failure !== null && (
        <div role="alert" className="bounty-alert bounty-alert-error">
          {failure}
        </div>
      )}
      <TermsNotice terms={terms} title="What changed" />
      <TermsFields
        idPrefix={id}
        draft={draft}
        large={isFreightSizePart(bounty.partName, `${bounty.make} ${bounty.model}`)}
        errors={errors}
        offerRef={offerRef}
        shippingRef={shippingRef}
        onChange={setDraft}
        onFixed={(field) => setErrors((current) => ({ ...current, [field]: undefined }))}
      />
      <TermsTotal draft={draft} feeBps={bounty.platformFeeBps} />
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 sm:min-h-9"
          disabled={saving}
          onClick={onClose}
        >
          Keep it as it is
        </Button>
        <Button
          type="submit"
          className="min-h-11 sm:min-h-9"
          aria-disabled={saving}
          aria-busy={saving}
        >
          {saving && <Loader2 aria-hidden="true" className="animate-spin" />}
          Save changes
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Lets a buyer who hears nothing raise the price or allow pickup, until someone makes an offer. */
export function ChangeTerms({
  bounty,
  busy,
  onSaved,
  onFailed,
  onRefresh,
}: {
  readonly bounty: BountySummary;
  readonly busy: boolean;
  readonly onSaved: () => void;
  /** Shows a message on the card, or clears it. */
  readonly onFailed: (message: string | null) => void;
  readonly onRefresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const saving = useRef(false);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const offered = bounty.offers.length > 0;

  const change = (next: boolean) => {
    if (saving.current) return;

    // Whoever closes the form has read what it said.
    if (!next) onFailed(null);

    setOpen(next);
  };

  return (
    <>
      {offered ? (
        <p ref={noteRef} className="text-muted-foreground text-xs leading-relaxed text-pretty">
          {OFFERS_MADE} Accept an offer, or cancel this bounty and post it again.
        </p>
      ) : (
        <button
          type="button"
          disabled={busy}
          className="bounties-btn bounties-btn-touch self-start"
          onClick={() => change(true)}
        >
          Change price or delivery
        </button>
      )}
      <Dialog open={open} onOpenChange={change}>
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain sm:max-w-[460px]"
          finalFocus={() => {
            const offers = noteRef.current
              ?.closest("article")
              ?.querySelector<HTMLElement>(".offer-list");

            if (!offers) return true;

            // The button that opened this is gone. Left to itself, the dialog would pick the first
            // button in the list, where a second Enter accepts the offer.
            offers.focus();

            return false;
          }}
        >
          {offered ? (
            <>
              <DialogHeader>
                <DialogTitle>You just got an offer</DialogTitle>
                <DialogDescription>
                  Nothing was changed. {OFFERS_MADE} Accept it, or cancel this bounty and post it
                  again.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => change(false)}>
                  See the offer
                </Button>
              </DialogFooter>
            </>
          ) : (
            <ChangeForm
              bounty={bounty}
              onSaving={(now) => {
                saving.current = now;
              }}
              onSaved={() => {
                saving.current = false;
                setOpen(false);
                onSaved();
              }}
              onFailed={onFailed}
              onRefresh={onRefresh}
              onClose={() => change(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
