import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { arrivalLabel, type SearchCard } from "@junkyard-index/inventory/search-card";
import { VehicleCardDetails } from "@junkyard-index/inventory/vehicle-card-details";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { ArrowUpRight, Copy, ImageOff, MapPin, Wrench } from "lucide-react";
import { useEffect, useRef, useState } from "react";

function Photo({ card, title, priority }: { card: SearchCard; title: string; priority: boolean }) {
  const [stage, setStage] = useState<"proxy" | "direct" | "missing">("proxy");
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const source = card.imageUrl?.trim();
  const stock = VehicleCardDetails.text(card.stockNumber);
  const target = source && YardPhotoRelay.wsrvSource(source, "https://junkyardindex.com");

  const proxy =
    target &&
    "https://wsrv.nl/?" + new URLSearchParams({ url: target, w: "640", q: "75", output: "webp" });

  useEffect(() => {
    const el = imgRef.current;

    if (el && el.complete && el.naturalWidth > 0) setLoaded(true);
  }, [stage, source]);

  if (!source || !/^https?:\/\//iu.test(source) || stage === "missing")
    return (
      <div className="guest-no-photo">
        <ImageOff aria-hidden="true" />
        <span>No photo</span>
        {stock && <span className="guest-photo-stock">Stock #{stock}</span>}
      </div>
    );

  const fromProxy = stage === "proxy" && Boolean(proxy);

  return (
    <div className="guest-photo">
      {!loaded && <span aria-hidden="true" className="guest-photo-shimmer" />}
      <img
        ref={imgRef}
        src={fromProxy && proxy ? proxy : source}
        alt={title}
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : "auto"}
        decoding="async"
        referrerPolicy={stage === "direct" ? "no-referrer" : undefined}
        onLoad={() => setLoaded(true)}
        onError={() => {
          setLoaded(false);
          setStage(fromProxy ? "direct" : "missing");
        }}
      />
      {stock && <span className="guest-photo-stock">Stock #{stock}</span>}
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
          <Copy aria-hidden="true" />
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
          {destination.label}
          <ArrowUpRight aria-hidden="true" />
        </a>
      )}
      <a
        href={
          "/bounties?" +
          new URLSearchParams({
            new: "1",
            year: String(card.year),
            make: card.make,
            model: VehicleName.display(card.model),
            ...(card.trim ? { trim: card.trim } : undefined),
            ...(card.vin.trim() ? { vin: card.vin.trim() } : undefined),
            ...(card.locationName ? { yard: card.locationName } : undefined),
          }).toString()
        }
        aria-label={`Post a pull bounty for the ${title}`}
      >
        <Wrench aria-hidden="true" />
        Request pull bounty
      </a>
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
  const color = VehicleCardDetails.text(card.color);

  return (
    <article aria-label={title} className="guest-card">
      <Photo card={card} title={title} priority={priority} />
      <div className="guest-card-body">
        <div className="guest-card-heading">
          <h3>{title}</h3>
          {(card.trim || color) && (
            <p className="guest-card-sub">
              {card.trim && <span className="guest-card-trim">{card.trim}</span>}
              {color && <span>{color}</span>}
            </p>
          )}
          {card.sourceModel && card.sourceModel !== card.model && (
            <small className="guest-card-muted">Yard model: {card.sourceModel}</small>
          )}
        </div>
        {(position || serviceLabel || card.isMissing) && (
          <div className="guest-card-badges">
            {position && (
              <span className="guest-badge guest-position">
                <MapPin aria-hidden="true" />
                {position}
              </span>
            )}
            {serviceLabel && (
              <span className="guest-badge guest-badge-service">
                <span className="guest-sr">Yard type: </span>
                {serviceLabel}
              </span>
            )}
            {card.isMissing && (
              <span className="guest-badge guest-badge-missing">
                {card.missingSinceAt === null
                  ? "Marked missing"
                  : "Missing since " +
                    arrivalLabel({
                      kind: "yard",
                      date: new Date(card.missingSinceAt * 1000).toISOString(),
                    })}
              </span>
            )}
          </div>
        )}
        {service.kind === "full_service" && (
          <small className="guest-card-muted">Parts may already be pulled. Call the yard.</small>
        )}
        <dl>
          <dt>Yard</dt>
          <dd>{card.locationName || "N/A"}</dd>
          <dt>Location</dt>
          <dd>
            {card.locationCity && card.locationCity !== "Unknown" ? card.locationCity + ", " : ""}
            {card.stateAbbr || "Unknown"}
            {miles && <span aria-label={miles + " from your location"}> · {miles}</span>}
          </dd>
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
      </div>
      <Destination card={card} title={title} />
    </article>
  );
}
