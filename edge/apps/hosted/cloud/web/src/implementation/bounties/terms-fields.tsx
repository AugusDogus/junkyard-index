import {
  BOUNTY_LIMITS,
  bountyFees,
  DEFAULT_PLATFORM_FEE_BPS,
  formatUsd,
  type BountyTerms,
  type DeliveryPreference,
} from "@junkyard-index/hosted-cloud-web/bounties";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import { useRef, type Ref } from "react";
import { ShippingHelp } from "./freight-note.tsx";
import { formatPullerPayout } from "./puller-payout.ts";
import { parseDollarsToCents } from "./submission.ts";

/** What a buyer offers, as typed. Posting a request and changing it share everything here. */
export interface TermsDraft {
  readonly deliveryPreference: DeliveryPreference;
  readonly bountyDollars: string;
  readonly shippingDollars: string;
}

type TermsField = "bountyDollars" | "shippingDollars";

const DELIVERY_ITEMS = [
  { value: "ship_to_me", label: "Ship to me" },
  { value: "local_pickup", label: "Local pickup" },
  { value: "either", label: "Shipping or local pickup" },
] as const;

export function formatDeliveryPreference(preference: DeliveryPreference): string {
  if (preference === "ship_to_me") return "Ship to buyer";

  if (preference === "local_pickup") return "Local pickup";

  return "Ship or pickup";
}

const shippingOf = (draft: TermsDraft) =>
  draft.deliveryPreference === "local_pickup" ? "0" : draft.shippingDollars;

export const termsOf = (draft: TermsDraft): BountyTerms => ({
  deliveryPreference: draft.deliveryPreference,
  bountyCents: parseDollarsToCents(draft.bountyDollars),
  shippingCents: parseDollarsToCents(shippingOf(draft)),
});

function parseDollarField(raw: string): number | null {
  const trimmed = raw.trim();

  if (!trimmed) return null;

  const value = Number(trimmed);

  return Number.isFinite(value) ? value : null;
}

export function validateTerms(
  draft: TermsDraft,
): readonly { readonly field: TermsField; readonly message: string }[] {
  const errors: { readonly field: TermsField; readonly message: string }[] = [];
  const { bountyCents, shippingCents } = termsOf(draft);
  const offer = parseDollarField(draft.bountyDollars);

  if (offer === null) {
    errors.push({
      field: "bountyDollars",
      message: "Enter your offer for the part and pull (at least $25).",
    });
  } else if (bountyCents < BOUNTY_LIMITS.minBountyCents) {
    errors.push({
      field: "bountyDollars",
      message: "Offer must be at least $25.",
    });
  } else if (bountyCents > BOUNTY_LIMITS.maxBountyCents) {
    errors.push({
      field: "bountyDollars",
      message: "Offer must be $5,000 or less.",
    });
  }

  const shipping = parseDollarField(shippingOf(draft));

  if (shipping === null) {
    errors.push({
      field: "shippingDollars",
      message: "Enter a shipping budget (or 0 if picking up locally).",
    });
  } else if (shipping < 0) {
    errors.push({
      field: "shippingDollars",
      message: "Shipping must be $0 or more.",
    });
  } else if (shippingCents > BOUNTY_LIMITS.maxShippingCents) {
    errors.push({
      field: "shippingDollars",
      message: "Shipping must be $2,000 or less.",
    });
  }

  return errors;
}

export function TermsFields({
  idPrefix,
  draft,
  large,
  errors,
  offerRef,
  shippingRef,
  onChange,
  onFixed,
}: {
  readonly idPrefix: string;
  readonly draft: TermsDraft;
  /** The part is often too big for a parcel. */
  readonly large: boolean;
  readonly errors: Readonly<Partial<Record<TermsField, string>>>;
  readonly offerRef: Ref<HTMLInputElement>;
  readonly shippingRef: Ref<HTMLInputElement>;
  readonly onChange: (draft: TermsDraft) => void;
  readonly onFixed: (field: TermsField) => void;
}) {
  const id = (name: string) => `${idPrefix}-${name}`;
  const pickup = draft.deliveryPreference === "local_pickup";
  /** What they typed before choosing pickup, for when they change their mind. */
  const shippingBefore = useRef("");

  const changeDelivery = (deliveryPreference: DeliveryPreference) => {
    if (deliveryPreference === "local_pickup") onFixed("shippingDollars");

    if (deliveryPreference === "local_pickup") {
      if (!pickup) shippingBefore.current = draft.shippingDollars;
      onChange({ ...draft, deliveryPreference, shippingDollars: "0" });

      return;
    }

    // A pickup's $0 is no answer to what shipping may cost.
    const shippingDollars = pickup ? shippingBefore.current : draft.shippingDollars;

    onChange({ ...draft, deliveryPreference, shippingDollars });
  };

  return (
    <>
      <div className="bounty-field">
        <label htmlFor={id("deliv")}>Delivery</label>
        <Select
          items={DELIVERY_ITEMS}
          value={draft.deliveryPreference}
          onValueChange={(value) => {
            if (value === "ship_to_me" || value === "local_pickup" || value === "either")
              changeDelivery(value);
          }}
        >
          <SelectTrigger
            id={id("deliv")}
            className="bg-background w-full data-[size=default]:h-11 sm:data-[size=default]:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            <SelectGroup>
              {DELIVERY_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>

      <div className="bounty-field">
        <label htmlFor={id("offer")}>Offer for part and pull ($)</label>
        <input
          ref={offerRef}
          id={id("offer")}
          type="number"
          inputMode="numeric"
          min={BOUNTY_LIMITS.minBountyCents / 100}
          max={BOUNTY_LIMITS.maxBountyCents / 100}
          step={1}
          required
          placeholder="150"
          aria-describedby={
            errors.bountyDollars ? `${id("offer-error")} ${id("offer-help")}` : id("offer-help")
          }
          aria-invalid={errors.bountyDollars !== undefined || undefined}
          className="bounties-input"
          value={draft.bountyDollars}
          onChange={(e) => {
            onChange({ ...draft, bountyDollars: e.target.value });
            onFixed("bountyDollars");
          }}
        />
        {errors.bountyDollars && (
          <p id={id("offer-error")} className="text-destructive text-xs font-medium">
            {errors.bountyDollars}
          </p>
        )}
        <p id={id("offer-help")} className="text-muted-foreground text-xs">
          Minimum $25.
        </p>
      </div>

      <div className="bounty-field">
        <label htmlFor={id("ship")}>Shipping ($)</label>
        <input
          ref={shippingRef}
          id={id("ship")}
          type="number"
          inputMode="numeric"
          min={0}
          max={BOUNTY_LIMITS.maxShippingCents / 100}
          step={1}
          required
          placeholder={pickup ? "0" : large ? undefined : "35"}
          readOnly={pickup}
          aria-describedby={
            errors.shippingDollars ? `${id("ship-error")} ${id("ship-help")}` : id("ship-help")
          }
          aria-invalid={errors.shippingDollars !== undefined || undefined}
          className={"bounties-input" + (pickup ? " bg-muted text-muted-foreground" : "")}
          value={shippingOf(draft)}
          onChange={(e) => {
            onChange({ ...draft, shippingDollars: e.target.value });
            onFixed("shippingDollars");
          }}
        />
        {errors.shippingDollars && (
          <p id={id("ship-error")} className="text-destructive text-xs font-medium">
            {errors.shippingDollars}
          </p>
        )}
        <ShippingHelp
          id={id("ship-help")}
          large={large}
          preference={draft.deliveryPreference}
          onChange={changeDelivery}
        />
      </div>
    </>
  );
}

/** The total and what the puller gets, once the price is one we accept. */
export function TermsTotal({
  draft,
  feeBps = DEFAULT_PLATFORM_FEE_BPS,
}: {
  readonly draft: TermsDraft;
  readonly feeBps?: number;
}) {
  const fees = bountyFees(termsOf(draft), feeBps);

  if (fees.bountyCents < BOUNTY_LIMITS.minBountyCents) return null;

  return (
    <p className="text-muted-foreground text-center text-xs leading-relaxed tabular-nums">
      Total <span className="text-foreground font-medium">{formatUsd(fees.buyerTotalCents)}</span> ·{" "}
      {formatPullerPayout(fees.bountyCents, fees.platformFeeCents, fees.shippingCents)} (
      {feeBps / 100}% fee).
    </p>
  );
}
