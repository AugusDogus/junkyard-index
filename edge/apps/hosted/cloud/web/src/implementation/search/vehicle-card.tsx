import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { arrivalLabel, type SearchCard } from "@junkyard-index/inventory/search-card";
import { VehicleCardDetails } from "@junkyard-index/inventory/vehicle-card-details";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { ArrowUpRight, Check, ImageOff, Info, MapPin, Wrench } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

export type PhotoStage = "proxy" | "direct" | "missing";

export function nextPhotoStageOnError(stage: PhotoStage, hasProxy: boolean): PhotoStage {
  return stage === "proxy" && hasProxy ? "direct" : "missing";
}

export function resolveCompletedPhotoState(
  img: { readonly complete: boolean; readonly naturalWidth: number } | null,
  stage: PhotoStage,
  hasProxy: boolean,
): { readonly loaded: boolean; readonly stage: PhotoStage } | null {
  if (!img?.complete) return null;

  if (img.naturalWidth > 0) return { loaded: true, stage };

  return { loaded: false, stage: nextPhotoStageOnError(stage, hasProxy) };
}

function Photo({ card, title, priority }: { card: SearchCard; title: string; priority: boolean }) {
  const source = card.imageUrl?.trim();
  const stock = VehicleCardDetails.text(card.stockNumber);
  const target = source && YardPhotoRelay.wsrvSource(source, "https://junkyardindex.com");

  const proxy =
    target &&
    "https://wsrv.nl/?" + new URLSearchParams({ url: target, w: "640", q: "75", output: "webp" });

  const hasProxy = Boolean(proxy);
  const [stage, setStage] = useState<PhotoStage>(hasProxy ? "proxy" : "direct");
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const resolved = resolveCompletedPhotoState(imgRef.current, stage, hasProxy);

    if (!resolved) return;

    setLoaded(resolved.loaded);

    if (resolved.stage !== stage) setStage(resolved.stage);
  }, [stage, source, hasProxy]);

  if (!source || !/^https?:\/\//iu.test(source) || stage === "missing")
    return (
      <div className="guest-no-photo">
        <ImageOff aria-hidden="true" />
        <span>No photo</span>
        {stock && <span className="guest-photo-stock">Stock #{stock}</span>}
      </div>
    );

  const fromProxy = stage === "proxy" && hasProxy;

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
        referrerPolicy={stage === "direct" && hasProxy ? "no-referrer" : undefined}
        onLoad={() => setLoaded(true)}
        onError={() => {
          setLoaded(false);
          setStage((current) => nextPhotoStageOnError(current, hasProxy));
        }}
      />
      {stock && <span className="guest-photo-stock">Stock #{stock}</span>}
    </div>
  );
}

type VinCopyStatus = "idle" | "copied" | "error";

function VinValue({ vin }: { readonly vin: string }) {
  const trimmed = vin.trim();
  const [status, setStatus] = useState<VinCopyStatus>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  if (!trimmed) return <dd className="guest-vin">N/A</dd>;

  async function copyVin() {
    if (timerRef.current !== null) clearTimeout(timerRef.current);

    try {
      await navigator.clipboard.writeText(trimmed);
      setStatus("copied");
      timerRef.current = setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 1500);
    } catch {
      setStatus("error");
      timerRef.current = setTimeout(() => {
        setStatus("idle");
        timerRef.current = null;
      }, 3000);
    }
  }

  const copied = status === "copied";

  return (
    <dd className="guest-vin">
      <button
        type="button"
        className={copied ? "guest-vin-copy guest-vin-copy-copied" : "guest-vin-copy"}
        onClick={copyVin}
        aria-label={`Copy VIN ${trimmed}`}
        title={copied ? "VIN copied" : "Click to copy VIN"}
        data-copied={copied ? "true" : undefined}
      >
        {copied ? (
          <>
            <span>Copied</span>
            <Check aria-hidden="true" />
          </>
        ) : (
          trimmed
        )}
      </button>
      <span role="status" className="guest-sr">
        {copied
          ? "VIN copied"
          : status === "error"
            ? "Could not copy VIN. Select and copy the VIN shown."
            : ""}
      </span>
    </dd>
  );
}

interface InfoPopoverTrigger {
  readonly pinned: boolean;
  readonly hovered: boolean;
  readonly focused: boolean;
}

const CLOSED_POPOVER: InfoPopoverTrigger = {
  pinned: false,
  hovered: false,
  focused: false,
};

function DestinationInfoPopover({ explanation }: { readonly explanation: string }) {
  const [trigger, setTrigger] = useState<InfoPopoverTrigger>(CLOSED_POPOVER);
  const popoverId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const suppressFocusRef = useRef(false);
  const open = trigger.pinned || trigger.hovered || trigger.focused;

  const closeAll = useCallback(() => {
    setTrigger(CLOSED_POPOVER);
  }, []);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) return;
      closeAll();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeAll();

      if (document.activeElement !== buttonRef.current) {
        suppressFocusRef.current = true;
        buttonRef.current?.focus();
      }
    }

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, closeAll]);

  return (
    <div
      ref={containerRef}
      className="guest-destination-info"
      onMouseEnter={() => setTrigger((prev) => (prev.hovered ? prev : { ...prev, hovered: true }))}
      onMouseLeave={() => setTrigger((prev) => (prev.hovered ? { ...prev, hovered: false } : prev))}
      onBlur={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          containerRef.current?.contains(event.relatedTarget)
        ) {
          return;
        }

        closeAll();
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="guest-destination-info-btn"
        aria-label="How to find this vehicle"
        aria-expanded={open}
        aria-controls={popoverId}
        aria-describedby={open ? popoverId : undefined}
        onFocus={() => {
          if (suppressFocusRef.current) {
            suppressFocusRef.current = false;

            return;
          }

          setTrigger((prev) => (prev.focused ? prev : { ...prev, focused: true }));
        }}
        onClick={() =>
          setTrigger((prev) => (prev.pinned ? CLOSED_POPOVER : { ...prev, pinned: true }))
        }
      >
        <Info aria-hidden="true" />
      </button>
      {open && (
        <div id={popoverId} role="tooltip" tabIndex={-1} className="guest-destination-popover">
          <p className="guest-destination-popover-title">How to find this vehicle</p>
          <p className="guest-destination-popover-body">{explanation}</p>
        </div>
      )}
    </div>
  );
}

function Destination({ card, title }: { card: SearchCard; title: string }) {
  const destination = VehicleDestination.resolve(card);

  return (
    <div className="guest-card-actions">
      {destination.kind === "inventory" ? (
        <a
          href={destination.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${destination.label} for the ${title} (opens in a new tab)`}
        >
          {destination.label}
          <ArrowUpRight aria-hidden="true" />
        </a>
      ) : (
        <div className="guest-card-primary-row">
          {destination.kind === "manual-search" ? (
            <a
              href={destination.href}
              target="_blank"
              rel="noopener noreferrer"
              className="guest-card-primary-link"
              aria-label={`${destination.label} for the ${title} (opens in a new tab)`}
            >
              {destination.label}
              <ArrowUpRight aria-hidden="true" />
            </a>
          ) : (
            <span className="guest-card-unavailable">Provider link unavailable</span>
          )}
          {destination.explanation && (
            <DestinationInfoPopover explanation={destination.explanation} />
          )}
        </div>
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
      <Photo key={card.imageUrl ?? ""} card={card} title={title} priority={priority} />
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
          <VinValue vin={card.vin} />
          <dt>Available</dt>
          <dd>{arrivalLabel(card.arrivalDate)}</dd>
        </dl>
      </div>
      <Destination card={card} title={title} />
    </article>
  );
}
