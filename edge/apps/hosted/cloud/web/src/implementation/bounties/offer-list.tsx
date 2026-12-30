import { formatUsd, type BountyOfferSummary } from "@junkyard-index/hosted-cloud-web/bounties";
import { MapPin, Truck } from "lucide-react";

const ready = (days: number) =>
  days === 1 ? "Ready in about a day" : `Ready in about ${days} days`;

function split({ offerCents, shippingCents, deliveryMethod }: BountyOfferSummary): string {
  if (shippingCents > 0) return `${formatUsd(offerCents)} + ${formatUsd(shippingCents)} shipping`;

  return deliveryMethod === "pickup" ? "No shipping cost" : "Shipping included";
}

/** Every offer shows the same facts in the same places, so the eye can run down them. */
export function OfferList({
  offers,
  busy,
  onAccept,
}: {
  readonly offers: readonly BountyOfferSummary[];
  readonly busy: boolean;
  readonly onAccept: (offer: BountyOfferSummary) => void;
}) {
  return (
    <ul className="offer-list">
      {offers.map((offer) => {
        const total = formatUsd(offer.offerCents + offer.shippingCents);
        const pickup = offer.deliveryMethod === "pickup";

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
            <button
              type="button"
              disabled={busy}
              className="offer-accept bounties-btn bounties-btn-primary bounties-btn-touch"
              onClick={() => onAccept(offer)}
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
