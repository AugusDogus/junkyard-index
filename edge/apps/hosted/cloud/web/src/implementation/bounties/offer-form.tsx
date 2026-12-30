import {
  calculateBountyFees,
  DEFAULT_PLATFORM_FEE_BPS,
  deliveryMethodFor,
  type BountyCommand,
  type BountyOfferSummary,
  type BountySummary,
  type DeliveryMethod,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ContactNote, useContactGuard } from "./contact-guard.tsx";
import { TermsNotice, useCurrentTerms } from "./current-terms.tsx";
import { PullerTerms } from "./deal-terms.tsx";
import { formatPullerPayout } from "./puller-payout.ts";
import { parseDollarsToCents } from "./submission.ts";

type OfferTerms = Omit<
  Extract<BountyCommand, { readonly action: "submit_offer" }>,
  "action" | "bountyId"
>;

/** The matching yard this puller visits, then the first matching yard, then any yard they named. */
export function suggestOfferYard(
  bounty: Pick<BountySummary, "matchingDonors" | "preferredYard">,
  frequentYards: string,
): string {
  const visited = frequentYards
    .split(/[,;\n]+/u)
    .map((yard) => yard.trim())
    .filter(Boolean);

  const donors = bounty.matchingDonors.map((donor) => donor.locationName);
  const known = new Set(visited.map((yard) => yard.toLocaleLowerCase("en-US")));

  return (
    donors.find((yard) => known.has(yard.toLocaleLowerCase("en-US"))) ??
    donors[0] ??
    bounty.preferredYard ??
    visited[0] ??
    ""
  );
}

const DELIVERY_CHOICES = [
  { value: "ship", label: "I ship it" },
  { value: "pickup", label: "Pickup" },
] as const;

const dollars = (cents: number) => String(cents / 100);

/** Opens with the focus on its first field, filled from the puller's own offer, profile or the bounty. */
export function OfferForm({
  bounty,
  myOffer,
  frequentYards,
  canShip,
  payoutsReady,
  showTerms,
  busy,
  error,
  onCancel,
  onSubmit,
}: {
  readonly bounty: BountySummary;
  readonly myOffer: BountyOfferSummary | null;
  readonly frequentYards: string;
  /** What the puller's profile says, or true without one. */
  readonly canShip: boolean;
  readonly payoutsReady: boolean;
  /** Off where payments are not switched on. */
  readonly showTerms: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onSubmit: (offer: OfferTerms) => void;
}) {
  const id = useId();
  const firstRef = useRef<HTMLInputElement>(null);

  const [offerDollars, setOfferDollars] = useState(
    dollars(myOffer?.offerCents ?? bounty.bountyCents),
  );

  const [shipDollars, setShipDollars] = useState(
    dollars(myOffer?.shippingCents ?? bounty.shippingCents),
  );

  const terms = useCurrentTerms(bounty, (before, now) => {
    // Amounts the puller did not touch follow the buyer's.
    setOfferDollars((typed) =>
      typed === dollars(before.bountyCents) ? dollars(now.bountyCents) : typed,
    );
    setShipDollars((typed) =>
      typed === dollars(before.shippingCents) ? dollars(now.shippingCents) : typed,
    );
  });

  const buyerTakesEither = bounty.deliveryPreference === "either";

  const [offeredDelivery, setOfferedDelivery] = useState<DeliveryMethod>(
    myOffer?.deliveryMethod ?? (canShip ? "ship" : "pickup"),
  );

  const delivery = deliveryMethodFor(bounty.deliveryPreference, offeredDelivery);
  const effectiveShipping = delivery === "pickup" ? "0" : shipDollars;

  const [yardName, setYardName] = useState(
    myOffer?.yardName ?? suggestOfferYard(bounty, frequentYards),
  );

  const [etaDays, setEtaDays] = useState(String(myOffer?.etaDays ?? 3));
  const [message, setMessage] = useState(myOffer?.message ?? "");

  const [attempted, setAttempted] = useState(false);
  const yardRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLInputElement>(null);
  const yardGuard = useContactGuard(`${id}-yard`, yardName, setYardName, { attempted });
  const messageGuard = useContactGuard(`${id}-note`, message, setMessage, { attempted });

  useEffect(() => firstRef.current?.focus(), []);

  const offerFees = calculateBountyFees(
    parseDollarsToCents(offerDollars),
    parseDollarsToCents(effectiveShipping),
    DEFAULT_PLATFORM_FEE_BPS,
  );

  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-border bg-muted p-4"
      onSubmit={(event) => {
        event.preventDefault();

        if (terms.mustLook()) return;

        if (yardGuard.found || messageGuard.found) {
          setAttempted(true);
          (yardGuard.found ? yardRef : messageRef).current?.focus();

          return;
        }

        onSubmit({
          offerCents: parseDollarsToCents(offerDollars),
          shippingCents: parseDollarsToCents(effectiveShipping),
          yardName,
          etaDays: Number(etaDays),
          message: message.trim() || undefined,
          deliveryMethod: delivery,
          seenTerms: terms.now,
        });
      }}
    >
      {error && (
        <div role="alert" className="bounty-alert bounty-alert-error">
          {error}
        </div>
      )}
      <TermsNotice
        terms={terms}
        title={error ? "What changed" : "The buyer changed this request"}
      />
      {buyerTakesEither && (
        <fieldset className="bounty-choice">
          <legend>How will the buyer get it? Either is fine with them.</legend>
          <div className="bounty-choice-options">
            {DELIVERY_CHOICES.map(({ value, label }) => (
              <label key={value} className="bounty-choice-option">
                <input
                  type="radio"
                  name={`${id}-delivery`}
                  value={value}
                  checked={offeredDelivery === value}
                  onChange={() => setOfferedDelivery(value)}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="bounty-form-grid bounty-form-grid-3">
        <div className="bounty-field">
          <label htmlFor={`${id}-offer`}>Pull bounty ($)</label>
          <input
            id={`${id}-offer`}
            ref={firstRef}
            type="number"
            min={25}
            max={5000}
            required
            className="bounties-input"
            value={offerDollars}
            onChange={(e) => setOfferDollars(e.target.value)}
          />
        </div>
        <div className="bounty-field">
          <label htmlFor={`${id}-shipping`}>Shipping ($)</label>
          <input
            id={`${id}-shipping`}
            type="number"
            min={0}
            max={2000}
            required
            readOnly={delivery === "pickup"}
            className="bounties-input"
            value={effectiveShipping}
            onChange={(e) => setShipDollars(e.target.value)}
          />
        </div>
        <div className="bounty-field">
          <label htmlFor={`${id}-days`}>Turnaround (days)</label>
          <input
            id={`${id}-days`}
            type="number"
            min={1}
            max={30}
            required
            className="bounties-input"
            value={etaDays}
            onChange={(e) => setEtaDays(e.target.value)}
          />
        </div>
      </div>
      <div className="bounty-field" onBlur={yardGuard.onBlur}>
        <label htmlFor={`${id}-yard`}>Yard you will pull from</label>
        <input
          ref={yardRef}
          {...yardGuard.field}
          id={`${id}-yard`}
          required
          minLength={2}
          maxLength={160}
          className="bounties-input"
          placeholder="e.g. Pick-n-Pull Austin"
          value={yardName}
          onChange={(e) => setYardName(e.target.value)}
        />
        <ContactNote guard={yardGuard} audience="offer" />
      </div>
      <div className="bounty-field" onBlur={messageGuard.onBlur}>
        <label htmlFor={`${id}-note`}>Note to buyer (optional)</label>
        <input
          ref={messageRef}
          {...messageGuard.field}
          id={`${id}-note`}
          maxLength={1000}
          className="bounties-input"
          placeholder={
            delivery === "pickup"
              ? "Going tomorrow morning, can meet after 5"
              : "Going tomorrow morning, can test it before shipping"
          }
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
        <ContactNote guard={messageGuard} audience="offer" />
      </div>
      {showTerms && <PullerTerms delivery={delivery} payoutsReady={payoutsReady} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs tabular-nums">
          {formatPullerPayout(
            offerFees.bountyCents,
            offerFees.platformFeeCents,
            offerFees.shippingCents,
          )}{" "}
          (after our 15% fee).
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" className="bounties-btn bounties-btn-touch" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="bounties-btn bounties-btn-primary bounties-btn-touch"
          >
            {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
            {busy ? "Sending" : "Submit offer"}
          </button>
        </div>
      </div>
    </form>
  );
}
