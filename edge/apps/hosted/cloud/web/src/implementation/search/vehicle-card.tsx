import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { arrivalLabel, type SearchCard } from "@junkyard-index/inventory/search-card";
import { VehicleCardDetails } from "@junkyard-index/inventory/vehicle-card-details";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { useState } from "react";

function Photo({ card, title, priority }: { card: SearchCard; title: string; priority: boolean }) {
  const [stage, setStage] = useState<"proxy" | "direct" | "missing">("proxy");
  const source = card.imageUrl?.trim();
  const stock = VehicleCardDetails.text(card.stockNumber);
  const target = source && YardPhotoRelay.wsrvSource(source, "https://junkyardindex.com");

  const proxy =
    target &&
    "https://wsrv.nl/?" + new URLSearchParams({ url: target, w: "640", q: "75", output: "webp" });

  if (!source || !/^https?:\/\//iu.test(source) || stage === "missing")
    return (
      <div className="guest-no-photo">
        <span>No photo</span>
        {stock && <span>Stock #{stock}</span>}
      </div>
    );

  const fromProxy = stage === "proxy" && Boolean(proxy);

  return (
    <div className="guest-photo">
      <img
        src={fromProxy && proxy ? proxy : source}
        alt={title}
        loading={priority ? "eager" : "lazy"}
        decoding="async"
        referrerPolicy={stage === "direct" ? "no-referrer" : undefined}
        onError={() => setStage(fromProxy ? "direct" : "missing")}
      />
      {stock && <span>Stock #{stock}</span>}
    </div>
  );
}

function Destination({ card, title }: { card: SearchCard; title: string }) {
  const [copyMessage, setCopyMessage] = useState("");
  const destination = VehicleDestination.resolve(card);

  async function copyVin() {
    try {
      await navigator.clipboard.writeText(card.vin.trim());
      setCopyMessage("VIN copied");
    } catch {
      setCopyMessage("Could not copy VIN. Select and copy the VIN shown above.");
    }
  }

  return (
    <div className="guest-card-actions">
      {destination.kind === "manual-search" && destination.explanation.length > 50 ? (
        <details>
          <summary>How to find this vehicle</summary>
          {destination.explanation}
        </details>
      ) : (
        destination.kind !== "inventory" && <p>{destination.explanation}</p>
      )}
      {destination.kind !== "inventory" && card.vin.trim() && (
        <button type="button" onClick={copyVin}>
          Copy VIN
        </button>
      )}
      {copyMessage && <p role="status">{copyMessage}</p>}
      {destination.kind !== "unavailable" && (
        <a
          href={destination.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${destination.label} for the ${title} (opens in a new tab)`}
        >
          {destination.label} ↗
        </a>
      )}
    </div>
  );
}

export function VehicleCard({
  card,
  priority,
  origin,
}: {
  card: SearchCard;
  priority: boolean;
  origin: { lat: number; lng: number } | null;
}) {
  const title = `${card.year} ${card.make} ${VehicleName.display(card.model)}`;
  const position = VehicleCardDetails.position(card);
  const miles = VehicleCardDetails.miles(VehicleCardDetails.distance(card, origin));
  const service = YardService.resolve(card.source, card.locationCode);
  const serviceLabel = YardService.label(service);

  return (
    <article aria-label={title} className="guest-card">
      <Photo card={card} title={title} priority={priority} />
      <div className="guest-card-body">
        <h3>{title}</h3>
        {card.trim && <p className="guest-card-trim">{card.trim}</p>}
        {card.sourceModel && card.sourceModel !== card.model && (
          <small className="guest-card-muted">Yard model: {card.sourceModel}</small>
        )}
        {VehicleCardDetails.text(card.color) && <p className="guest-card-muted">{card.color}</p>}
        {card.isMissing && (
          <p className="guest-badge-missing">
            {card.missingSinceAt === null
              ? "Marked missing"
              : "Missing since " +
                arrivalLabel({
                  kind: "yard",
                  date: new Date(card.missingSinceAt * 1000).toISOString(),
                })}
          </p>
        )}
        {serviceLabel && <p className="guest-badge-service">Yard type: {serviceLabel}</p>}
        {service.kind === "full_service" && (
          <small className="guest-card-muted">Parts may already be pulled. Call the yard.</small>
        )}
        {position && <p className="guest-position">{position}</p>}
        <dl>
          <dt>Yard</dt>
          <dd>{card.locationName || "N/A"}</dd>
          {VehicleCardDetails.text(card.engine) && (
            <>
              <dt>Engine</dt>
              <dd>{card.engine}</dd>
            </>
          )}
          {VehicleCardDetails.text(card.transmission) && (
            <>
              <dt>Transmission</dt>
              <dd>{card.transmission}</dd>
            </>
          )}
          <dt>VIN</dt>
          <dd className="guest-vin">{card.vin || "N/A"}</dd>
          <dt>Available</dt>
          <dd>{arrivalLabel(card.arrivalDate)}</dd>
        </dl>
        <p className="guest-card-location">
          {card.locationCity && card.locationCity !== "Unknown" ? card.locationCity + ", " : ""}
          {card.stateAbbr || "Unknown"}
          {miles && <span aria-label={miles + " from your location"}> · {miles}</span>}
        </p>
      </div>
      <Destination card={card} title={title} />
    </article>
  );
}
