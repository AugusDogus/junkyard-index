import {
  deliveryMethodFor,
  formatUsd,
  type BountyOfferSummary,
  type DeliveryPreference,
  type OfferTerms,
} from "@junkyard-index/hosted-cloud-web/bounties";
import { MapPin, Truck } from "lucide-react";
import { useEffect, useRef } from "react";

/** What the buyer reads on this offer, and so what accepting it agrees to. */
const offerTerms = (offer: BountyOfferSummary, preference: DeliveryPreference): OfferTerms => ({
  offerCents: offer.offerCents,
  shippingCents: offer.shippingCents,
  deliveryMethod: deliveryMethodFor(preference, offer.deliveryMethod),
  etaDays: offer.etaDays,
});

/** One line for each thing that is not what the buyer tried to accept. */
function offerChanges(before: OfferTerms, now: OfferTerms): readonly string[] {
  const facts = (terms: OfferTerms) => [
    ["Part and pull", formatUsd(terms.offerCents)] as const,
    ["Shipping", formatUsd(terms.shippingCents)] as const,
    ["Delivery", terms.deliveryMethod === "pickup" ? "You pick it up" : "Ships to you"] as const,
    ["Ready in", terms.etaDays === 1 ? "1 day" : `${terms.etaDays} days`] as const,
  ];

  const was = new Map(facts(before));

  return facts(now).flatMap(([name, value]) =>
    value === was.get(name) ? [] : [`${name}: ${value} (was ${was.get(name)})`],
  );
}

/** Stands right above the button, and takes the focus the refused tap left behind. */
function OfferChanged({ changes }: { readonly changes: readonly string[] }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current?.scrollIntoView({ block: "center" });
    ref.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div ref={ref} tabIndex={-1} className="offer-changed contact-note">
      <strong>What changed</strong>
      <ul>
        {changes.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

const ready = (days: number) =>
  days === 1 ? "Ready in about a day" : `Ready in about ${days} days`;

function split({ offerCents, shippingCents, deliveryMethod }: BountyOfferSummary): string {
  if (shippingCents > 0) return `${formatUsd(offerCents)} + ${formatUsd(shippingCents)} shipping`;

  return deliveryMethod === "pickup" ? "No shipping cost" : "Shipping included";
}

/** Every offer shows the same facts in the same places, so the eye can run down them. */
export function OfferList({
  offers,
  preference,
  tried,
  busy,
  onAccept,
}: {
  readonly offers: readonly BountyOfferSummary[];
  readonly preference: DeliveryPreference;
  /** The offer the buyer last tried to accept, as they saw it. */
  readonly tried: { readonly offerId: string; readonly terms: OfferTerms } | null;
  readonly busy: boolean;
  readonly onAccept: (offer: BountyOfferSummary, terms: OfferTerms) => void;
}) {
  return (
    <ul className="offer-list" tabIndex={-1} aria-label="Offers">
      {offers.map((offer) => {
        const total = formatUsd(offer.offerCents + offer.shippingCents);
        const terms = offerTerms(offer, preference);
        const pickup = terms.deliveryMethod === "pickup";
        const changes = tried?.offerId === offer.id ? offerChanges(tried.terms, terms) : [];

        return (
          <li key={offer.id} className="offer">
            <div className="offer-price">
              <span className="offer-total">{total}</span>
              <span className="offer-detail">{split(offer)}</span>
            </div>
            <div className="offer-delivery">
              <span className="offer-method">
                {pickup ? (
                  <MapPin aria-hidden="true" className="size-4" />
                ) : (
                  <Truck aria-hidden="true" className="size-4" />
                )}
                {pickup ? "You pick it up" : "Ships to you"}
              </span>
              <span className="offer-detail">{ready(offer.etaDays)}</span>
            </div>
            <div className="offer-puller">
              <span className="offer-name">{offer.pullerDisplayName}</span>
              <span className="offer-detail">{offer.yardName}</span>
            </div>
            {offer.message && <p className="offer-note">{offer.message}</p>}
            {changes.length > 0 && <OfferChanged key={changes.join()} changes={changes} />}
            <button
              type="button"
              disabled={busy}
              className="offer-accept bounties-btn bounties-btn-primary bounties-btn-touch"
              onClick={() => onAccept(offer, terms)}
            >
              Accept offer
              <span className="sr-only">
                {" "}
                from {offer.pullerDisplayName} for {total}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
