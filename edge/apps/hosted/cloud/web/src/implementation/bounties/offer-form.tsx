import {
  calculateBountyFees,
  DEFAULT_PLATFORM_FEE_BPS,
  type BountyCommand,
  type BountyOfferSummary,
  type BountySummary,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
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

const dollars = (cents: number) => String(cents / 100);

/** Opens with the focus on its first field, filled from the puller's own offer, profile or the bounty. */
export function OfferForm({
  bounty,
  myOffer,
  frequentYards,
  busy,
  error,
  onCancel,
  onSubmit,
}: {
  readonly bounty: BountySummary;
  readonly myOffer: BountyOfferSummary | null;
  readonly frequentYards: string;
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

  const [yardName, setYardName] = useState(
    myOffer?.yardName ?? suggestOfferYard(bounty, frequentYards),
  );

  const [etaDays, setEtaDays] = useState(String(myOffer?.etaDays ?? 3));
  const [message, setMessage] = useState(myOffer?.message ?? "");

  useEffect(() => firstRef.current?.focus(), []);

  const offerFees = calculateBountyFees(
    parseDollarsToCents(offerDollars),
    parseDollarsToCents(shipDollars),
    DEFAULT_PLATFORM_FEE_BPS,
  );

  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-border bg-muted p-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({
          offerCents: parseDollarsToCents(offerDollars),
          shippingCents: parseDollarsToCents(shipDollars),
          yardName,
          etaDays: Number(etaDays),
          message: message.trim() || undefined,
        });
      }}
    >
      {error && (
        <div role="alert" className="bounty-alert bounty-alert-error">
          {error}
        </div>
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
            className="bounties-input"
            value={shipDollars}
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
      <div className="bounty-field">
        <label htmlFor={`${id}-yard`}>Yard you will pull from</label>
        <input
          id={`${id}-yard`}
          required
          minLength={2}
          maxLength={160}
          className="bounties-input"
          placeholder="e.g. Pick-n-Pull Austin"
          value={yardName}
          onChange={(e) => setYardName(e.target.value)}
        />
      </div>
      <div className="bounty-field">
        <label htmlFor={`${id}-note`}>Note to buyer (optional)</label>
        <input
          id={`${id}-note`}
          maxLength={1000}
          className="bounties-input"
          placeholder="Going to this yard tomorrow morning, can test before shipping"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs tabular-nums">
          {formatPullerPayout(
            offerFees.bountyCents,
            offerFees.platformFeeCents,
            offerFees.shippingCents,
          )}{" "}
          (after 15% JYI fee).
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" className="bounties-btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className="bounties-btn bounties-btn-primary">
            {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
            {busy ? "Sending" : "Submit Offer"}
          </button>
        </div>
      </div>
    </form>
  );
}
