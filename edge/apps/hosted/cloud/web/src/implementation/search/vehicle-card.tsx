import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import {
  VehicleCardDetails,
  type VehicleDateLine,
} from "@junkyard-index/inventory/vehicle-card-details";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { domId, StandIn } from "@junkyard-index/marketing/stand-in";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@junkyard-index/marketing/ui/dialog";
import { ArrowUpRight, Check, ImageOff, Info, LoaderCircle, Maximize2 } from "lucide-react";
import { memo, useCallback, useEffect, useId, useRef, useState } from "react";

export type PhotoStage = "proxy" | "direct" | "missing";

// The card shows a 2:1 crop, about 390 px wide on desktop and full width on phones.
const cardPhotoWidths = [400, 640];

const cardPhotoSizes =
  "(max-width: 767px) calc(100vw - 2rem), (max-width: 1023px) 50vw, min(33vw, 391px)";

/** A resized photo, never enlarged past the original. `height` crops it to that shape. */
export function photoPreviewUrl(
  source: string,
  width: number,
  quality: number,
  height?: number,
): string | null {
  const target = YardPhotoRelay.wsrvSource(source, "https://junkyardindex.com");

  if (!target) return null;

  return (
    "https://wsrv.nl/?" +
    new URLSearchParams({
      url: target,
      w: String(width),
      ...(height === undefined ? undefined : { h: String(height), fit: "cover" }),
      we: "",
      q: String(quality),
      output: "webp",
    })
  );
}

function cardPhotoSrcSet(source: string): string {
  return cardPhotoWidths
    .map((width) => `${photoPreviewUrl(source, width, 75, width / 2)} ${width}w`)
    .join(", ");
}

function bountyHref(card: SearchCard): string {
  return (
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
  );
}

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

const DATE_TONE_CLASS: Record<VehicleDateLine["kind"], string> = {
  available: "",
  stale: "guest-card-stale",
  missing: "guest-card-missing",
};

const fullPhotoUrl = (source: string) => photoPreviewUrl(source, 1400, 85);

export type ListingClickElement = "title" | "button";

export function recordListingClick(
  element: ListingClickElement,
  destinationKind: "inventory" | "manual-search",
) {
  recordBuyerEvent({
    event: "vehicle_listing_clicked",
    properties: {
      element,
      destination_kind: destinationKind,
    },
  });
}

function PhotoLightbox({
  card,
  title,
  source,
  preview,
  initialStage,
  hasProxy,
  onClose,
}: {
  readonly card: SearchCard;
  readonly title: string;
  readonly source: string;
  /** The card's photo, already loaded, to show until the full one arrives. */
  readonly preview: string | null;
  readonly initialStage: PhotoStage;
  readonly hasProxy: boolean;
  readonly onClose: () => void;
}) {
  const highResProxy = hasProxy ? fullPhotoUrl(source) : null;

  const [stage, setStage] = useState<PhotoStage>(
    initialStage === "proxy" && highResProxy ? "proxy" : "direct",
  );

  const src = stage === "proxy" && highResProxy ? highResProxy : source;
  const [loaded, setLoaded] = useState(() => Boolean(preview && preview === src));
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const resolved = resolveCompletedPhotoState(imgRef.current, stage, Boolean(highResProxy));

    if (!resolved) return;

    setLoaded(resolved.loaded);

    if (resolved.stage !== stage) setStage(resolved.stage);
  }, [stage, src, highResProxy]);

  const destination = VehicleDestination.resolve(card);
  const destinationText = VehicleCardDetails.destinationLabel(destination);
  const stock = VehicleCardDetails.text(card.stockNumber);
  const position = VehicleCardDetails.position(card);

  const place = VehicleCardDetails.yardPlace({
    name: card.locationName,
    city: card.locationCity,
    state: card.stateAbbr,
  }).full;

  const dateLine = VehicleCardDetails.searchDate(card);

  const subtitle = [place, position || null, stock ? `Stock ${stock}` : null]
    .filter(Boolean)
    .join(" · ");

  const vin = card.vin.trim();

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="gap-3 p-4 sm:max-w-3xl sm:p-5">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {subtitle && <DialogDescription>{subtitle}</DialogDescription>}
        </DialogHeader>
        {/* One size for every photo and state, so the dialog never moves while loading. */}
        <div className="bg-muted/60 border-border relative aspect-[4/3] max-h-[66dvh] w-full overflow-hidden rounded-lg border">
          {stage === "missing" ? (
            preview ? (
              // The full photo failed. The card's smaller one is still the real car.
              <img
                src={preview}
                alt={title}
                className="absolute inset-0 size-full object-contain"
              />
            ) : (
              <div className="text-muted-foreground flex size-full flex-col items-center justify-center gap-2 text-sm">
                <NoPhoto card={card} failed size="dialog" />
              </div>
            )
          ) : (
            <>
              {!loaded &&
                (preview ? (
                  <>
                    <img
                      src={preview}
                      alt=""
                      className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-xl"
                    />
                    {/* The card crops the middle of the photo, so this lines up with the full one. */}
                    <img
                      src={preview}
                      alt=""
                      className="absolute inset-0 size-full object-contain"
                    />
                  </>
                ) : (
                  <span aria-hidden="true" className="guest-photo-shimmer" />
                ))}
              <img
                ref={imgRef}
                src={src}
                alt={title}
                fetchPriority="high"
                className={
                  "absolute inset-0 size-full object-contain transition-opacity duration-150 motion-reduce:transition-none" +
                  (loaded ? "" : " opacity-0")
                }
                referrerPolicy={stage === "direct" && hasProxy ? "no-referrer" : undefined}
                onLoad={() => setLoaded(true)}
                onError={() =>
                  setStage((current) => nextPhotoStageOnError(current, Boolean(highResProxy)))
                }
              />
              {!loaded && (
                <span
                  role="status"
                  className="bg-background/80 text-foreground absolute right-3 bottom-3 rounded-full p-1.5"
                >
                  <LoaderCircle
                    className="size-4 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  <span className="sr-only">Loading the full photo</span>
                </span>
              )}
            </>
          )}
        </div>
        <div className="border-border flex flex-col gap-3 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
            {vin && <span className="text-foreground select-all">{`VIN ${vin}`}</span>}
            <span className={DATE_TONE_CLASS[dateLine.kind] || undefined}>{dateLine.text}</span>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <a href={bountyHref(card)} className={buttonVariants({ variant: "ghost", size: "sm" })}>
              Request a pull
            </a>
            {destination.kind !== "unavailable" && (
              <a
                href={destination.href}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: "outline", size: "sm" })}
                title={destination.explanation}
                onClick={() => recordListingClick("button", destination.kind)}
              >
                {destinationText}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const hasArt = (drawing: string) => document.getElementById(domId(drawing)) !== null;

/** Brings a car's drawing into the page. Repeated calls share one download. */
const loadDrawing = (drawing: string) =>
  import("@junkyard-index/marketing/stand-in/load").then(({ loadArt }) => loadArt(drawing));

/**
 * Stands in for a missing photo. The page brings the drawings for cars listed without one. When a
 * photo fails instead, the shimmer stays until the car's drawing has loaded, and the plain label
 * is left for when that fails too.
 */
function NoPhoto({
  card,
  failed,
  size = "card",
}: {
  readonly card: SearchCard;
  readonly failed: boolean;
  readonly size?: "card" | "dialog";
}) {
  const { drawing, bodyType } = card;

  const [state, setState] = useState<"loading" | "drawn" | "plain">(
    drawing === undefined ? "plain" : failed ? "loading" : "drawn",
  );

  // The page brings this drawing. When it could not, the card loads it like after a failed photo.
  useEffect(() => {
    if (state === "drawn" && drawing !== undefined && !hasArt(drawing)) setState("loading");
  }, [state, drawing]);

  useEffect(() => {
    if (state !== "loading" || drawing === undefined) return;
    let current = true;

    loadDrawing(drawing)
      .catch(() => false)
      .then((loaded) => {
        if (current) setState(loaded ? "drawn" : "plain");
      });

    return () => {
      current = false;
    };
  }, [state, drawing]);

  if (state === "loading") return <span aria-hidden="true" className="guest-photo-shimmer" />;

  if (state === "drawn" && drawing !== undefined)
    return (
      <StandIn
        size={size}
        car={{
          id: card.objectID,
          drawing,
          body: bodyType ?? null,
          color: card.color,
          yard: `${card.source}:${card.locationCode}`,
          state: card.stateAbbr,
          arrival: card.arrivalDate.kind === "yard" ? card.arrivalDate.date : null,
        }}
      />
    );

  return (
    <>
      <ImageOff aria-hidden="true" />
      <span>{failed ? "Photo could not be loaded." : "No photo"}</span>
    </>
  );
}

function Photo({ card, title, priority }: { card: SearchCard; title: string; priority: boolean }) {
  const source = card.imageUrl?.trim();
  const proxy = source ? photoPreviewUrl(source, 640, 75, 320) : null;
  const hasProxy = Boolean(proxy);
  const [stage, setStage] = useState<PhotoStage>(hasProxy ? "proxy" : "direct");
  const [loaded, setLoaded] = useState(false);
  const [lightbox, setLightbox] = useState<{ readonly preview: string | null } | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const prefetched = useRef(false);

  useEffect(() => {
    const resolved = resolveCompletedPhotoState(imgRef.current, stage, hasProxy);

    if (!resolved) return;

    setLoaded(resolved.loaded);

    if (resolved.stage !== stage) setStage(resolved.stage);
  }, [stage, source, hasProxy]);

  const hasPhoto = source !== undefined && /^https?:\/\//iu.test(source);

  // Kept in both returns below, so an open dialog survives the card's own photo failing.
  const dialog = lightbox && source && (
    <PhotoLightbox
      card={card}
      title={title}
      source={source}
      preview={lightbox.preview}
      initialStage={stage}
      hasProxy={hasProxy}
      onClose={() => setLightbox(null)}
    />
  );

  if (!hasPhoto || stage === "missing")
    return (
      <>
        <div className="guest-no-photo">
          <NoPhoto card={card} failed={hasPhoto} />
        </div>
        {dialog}
      </>
    );

  const fromProxy = stage === "proxy" && hasProxy;

  // The proxy takes over a second to make a full photo nobody has opened yet.
  // Pointing at a photo usually comes before opening it, so ask for it then.
  const prefetchFullPhoto = () => {
    const full = fromProxy && !prefetched.current ? fullPhotoUrl(source) : null;

    if (!full) return;
    prefetched.current = true;
    new Image().src = full;
  };

  return (
    <>
      <div className="guest-photo">
        <button
          type="button"
          className="guest-photo-trigger"
          aria-label={`Inspect photo of ${title}`}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") prefetchFullPhoto();
          }}
          onPointerDown={prefetchFullPhoto}
          onFocus={prefetchFullPhoto}
          onClick={() =>
            setLightbox({
              preview: loaded
                ? imgRef.current?.currentSrc || (fromProxy && proxy ? proxy : source)
                : null,
            })
          }
        >
          {!loaded && <span aria-hidden="true" className="guest-photo-shimmer" />}
          <img
            ref={imgRef}
            sizes={fromProxy ? cardPhotoSizes : undefined}
            srcSet={fromProxy ? cardPhotoSrcSet(source) : undefined}
            src={fromProxy && proxy ? proxy : source}
            alt={title}
            data-failed={stage === "direct" && hasProxy && !loaded ? "" : undefined}
            loading={priority ? "eager" : "lazy"}
            fetchPriority={priority ? "high" : "auto"}
            decoding="async"
            referrerPolicy={stage === "direct" && hasProxy ? "no-referrer" : undefined}
            onLoad={() => setLoaded(true)}
            onError={() => {
              setLoaded(false);
              setStage((current) => nextPhotoStageOnError(current, hasProxy));

              // The yard's own copy may still work. If not, the drawing is ready by then.
              if (card.drawing !== undefined) loadDrawing(card.drawing).catch(() => false);
            }}
          />
          <span aria-hidden="true" className="guest-photo-expand">
            <Maximize2 />
          </span>
        </button>
      </div>
      {dialog}
    </>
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

  if (!trimmed) return null;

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
    <span className="guest-vin">
      <span aria-hidden="true">VIN</span>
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
    </span>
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

function Destination({
  card,
  title,
  destination,
  label,
}: {
  card: SearchCard;
  title: string;
  destination: ReturnType<typeof VehicleDestination.resolve>;
  label: string;
}) {
  return (
    <div className="guest-card-actions">
      {destination.kind === "inventory" && !destination.explanation ? (
        <a
          href={destination.href}
          target="_blank"
          rel="noopener noreferrer"
          className="guest-card-primary-link"
          aria-label={`${label} for the ${title} (opens in a new tab)`}
          onClick={() => recordListingClick("button", "inventory")}
        >
          {label}
        </a>
      ) : (
        <div className="guest-card-primary-row">
          {destination.kind !== "unavailable" ? (
            <a
              href={destination.href}
              target="_blank"
              rel="noopener noreferrer"
              className="guest-card-primary-link"
              title={destination.explanation}
              aria-label={
                destination.explanation
                  ? `${label} for the ${title} (opens in a new tab). ${destination.explanation}`
                  : `${label} for the ${title} (opens in a new tab)`
              }
              onClick={() => recordListingClick("button", destination.kind)}
            >
              {label}
            </a>
          ) : (
            <span className="guest-card-unavailable">{label}</span>
          )}
          {destination.explanation && (
            <DestinationInfoPopover explanation={destination.explanation} />
          )}
        </div>
      )}
      <a
        href={bountyHref(card)}
        className="guest-card-pull-link"
        aria-label={`Request a pull for the ${title}`}
      >
        Request a pull
      </a>
    </div>
  );
}

/** Memoized because every keystroke in the search field renders the whole page. */
export const VehicleCard = memo(function VehicleCard({
  card,
  priority,
  origin,
}: {
  card: SearchCard;
  priority: boolean;
  origin: { lat: number; lng: number } | null;
}) {
  const titleParts = VehicleCardDetails.titleParts({
    year: card.year,
    make: card.make,
    model: card.model,
    trim: card.trim,
  });

  const yardLine = VehicleCardDetails.yardPlace({
    name: card.locationName,
    city: card.locationCity,
    state: card.stateAbbr,
  }).full;

  const position = VehicleCardDetails.position(card);
  const miles = VehicleCardDetails.miles(VehicleCardDetails.distance(card, origin));
  const service = YardService.resolve(card.source, card.locationCode);
  const serviceLabel = YardService.label(service);
  const color = VehicleCardDetails.color(card.color);

  const yardModel = VehicleCardDetails.yardModel({
    title: titleParts.full,
    sourceModel: card.sourceModel,
  });

  const specLine = VehicleCardDetails.specs([
    color,
    card.engine,
    card.transmission,
    serviceLabel,
    yardModel,
  ]);

  const dateLine = VehicleCardDetails.searchDate(card);
  const destination = VehicleDestination.resolve(card);
  const destinationLabel = VehicleCardDetails.destinationLabel(destination);
  const vin = card.vin.trim();
  const stock = VehicleCardDetails.text(card.stockNumber);
  const hasIds = Boolean(vin || stock);

  const toneClass = DATE_TONE_CLASS[dateLine.kind];

  const dateClass =
    "guest-card-date" +
    (!position && !specLine ? " guest-card-block-spaced" : "") +
    (toneClass ? ` ${toneClass}` : "");

  const titleContent = (
    <>
      {titleParts.base}
      {titleParts.trim && (
        <>
          {" "}
          <span className="guest-card-trim">{titleParts.trim}</span>
        </>
      )}
    </>
  );

  return (
    <article aria-label={titleParts.full} className="guest-card">
      <Photo key={card.imageUrl ?? ""} card={card} title={titleParts.full} priority={priority} />
      <div className="guest-card-body">
        <h3 className="guest-card-title">
          {destination.kind === "unavailable" ? (
            titleContent
          ) : (
            <a
              href={destination.href}
              target="_blank"
              rel="noopener noreferrer"
              className="guest-card-title-link"
              title={destination.explanation}
              aria-label={
                destination.explanation
                  ? `${titleParts.full} (${destinationLabel}, opens in a new tab). ${destination.explanation}`
                  : `${titleParts.full} (${destinationLabel}, opens in a new tab)`
              }
              onClick={() => recordListingClick("title", destination.kind)}
            >
              {titleContent}
            </a>
          )}
        </h3>
        {(yardLine || miles) && (
          <p className="guest-card-yard">
            {yardLine}
            {miles && (
              <span className="guest-card-distance" aria-label={`${miles} from your location`}>
                {yardLine && <span aria-hidden="true"> · </span>}
                {miles}
              </span>
            )}
          </p>
        )}
        {position && <p className="guest-card-location">{position}</p>}
        {specLine && (
          <p className={position ? "guest-card-specs" : "guest-card-specs guest-card-block-spaced"}>
            {specLine}
          </p>
        )}
        <p className={dateClass}>{dateLine.text}</p>
        {hasIds && (
          <p className="guest-card-ids">
            <VinValue vin={card.vin} />
            {stock && (
              <span className="guest-stock">
                {vin ? (
                  <>
                    <span className="guest-sr">Stock number </span>
                    {stock}
                  </>
                ) : (
                  <>
                    Stock <span className="guest-sr">number </span>
                    {stock}
                  </>
                )}
              </span>
            )}
          </p>
        )}
      </div>
      <Destination
        card={card}
        title={titleParts.full}
        destination={destination}
        label={destinationLabel}
      />
    </article>
  );
});
