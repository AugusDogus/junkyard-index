import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleCardDetails } from "@junkyard-index/inventory/vehicle-card-details";
import { YardListing } from "@junkyard-index/inventory/yard-listing";
import { siteOrigin } from "../../content/site-origin.ts";
import { StandIn, type StandInCar } from "../stand-in/StandIn.tsx";
import { listingLink } from "./listing-link.ts";

type Row = ReturnType<typeof YardListing.vehicle>;

/** `standIn` is what settle-photos.ts draws when this photo fails. */
function photo(src: string, standIn: StandInCar | null) {
  const target = YardPhotoRelay.wsrvSource(src, siteOrigin);

  const proxy =
    target === null
      ? src
      : "https://wsrv.nl/?" +
        new URLSearchParams({ url: target, w: "256", q: "75", output: "webp" });

  return (
    <div
      data-car={standIn?.id}
      data-drawing={standIn?.drawing}
      data-body={standIn?.body ?? undefined}
      data-color={standIn?.color ?? undefined}
      data-yard={standIn?.yard}
      data-state={standIn?.state}
      data-arrival={standIn?.arrival ?? undefined}
      className="border-border bg-muted relative aspect-[4/3] w-24 shrink-0 self-start overflow-hidden rounded-lg border sm:w-32"
    >
      <span
        aria-hidden="true"
        data-photo-loading
        className="bg-muted-foreground/15 absolute inset-0 animate-pulse"
      />
      <img
        data-yard-photo
        data-original={src}
        src={proxy}
        alt=""
        width={128}
        height={96}
        loading="lazy"
        decoding="async"
        className="relative size-full object-cover transition-transform duration-200 group-hover/photo:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover/photo:scale-100"
      />
    </div>
  );
}

export function VehicleRow({
  vehicle,
  source,
  badgesUntil,
  stale,
  layout = "columns",
  standIn,
  yard,
  now,
  timeZone,
}: {
  vehicle: Row;
  source: IngestionSource;
  badgesUntil: number | null;
  stale: string | null;
  layout?: "stacked" | "columns";
  /** The drawing for this car, shown without a photo or when its photo fails. */
  standIn?: StandInCar | undefined;
  yard?: { name: string; href: string; place: string; city?: string; state?: string };
  now?: number;
  timeZone?: string;
}) {
  const columns = layout === "columns";
  const v = vehicle;
  const resolvedNow = now ?? badgesUntil ?? Date.now();

  const resolvedTimeZone =
    timeZone ?? (yard?.state ? VehicleCardDetails.yardTimeZone({ state: yard.state }) : "UTC");

  const titleParts = VehicleCardDetails.titleParts({
    year: v.year,
    make: v.make,
    model: v.model,
    trim: v.trim,
  });

  const color = VehicleCardDetails.color(v.color);
  const engine = VehicleCardDetails.text(v.engine);

  const yardModel = VehicleCardDetails.yardModel({
    title: titleParts.full,
    sourceModel: v.sourceModel,
  });

  const detailLine = VehicleCardDetails.specs([color, engine, yardModel]);

  const dateText =
    stale ??
    VehicleCardDetails.yardAddedDate(v.addedBy, v.addedAt, {
      now: resolvedNow,
      timeZone: resolvedTimeZone,
    });

  const location = VehicleCardDetails.position(v);

  const isFresh = VehicleCardDetails.isNewYardArrival({
    addedBy: v.addedBy,
    addedAt: v.addedAt,
    badgesUntil,
    stale,
    timeZone: resolvedTimeZone,
  });

  const listing = listingLink({
    source,
    detailsUrl: v.detailsUrl,
    stockNumber: v.stockNumber,
  });

  const rawPhoto = v.imageUrl?.trim() || null;
  const thumb = rawPhoto ? photo(rawPhoto, standIn ?? null) : null;
  const vin = v.vin.trim();
  const stock = VehicleCardDetails.text(v.stockNumber);

  const yardDisplay = yard
    ? yard.city !== undefined || yard.state !== undefined
      ? VehicleCardDetails.yardPlace({
          name: yard.name,
          city: yard.city,
          state: yard.state,
        })
      : (() => {
          const [city, state] = yard.place.split(",").map((part) => part.trim());

          return VehicleCardDetails.yardPlace({
            name: yard.name,
            city,
            state,
          });
        })()
    : null;

  const titleContent = (
    <>
      {titleParts.base}
      {titleParts.trim && (
        <>
          {" "}
          <span className="text-muted-foreground font-normal">{titleParts.trim}</span>
        </>
      )}
    </>
  );

  return (
    <li
      data-yard-vehicle-row
      className={
        "flex gap-3.5 py-3.5 [content-visibility:auto] sm:gap-5 sm:py-4 " +
        (columns
          ? "[contain-intrinsic-size:auto_7rem] sm:[contain-intrinsic-size:auto_6rem]"
          : "[contain-intrinsic-size:auto_8rem] sm:[contain-intrinsic-size:auto_6.5rem]")
      }
    >
      {thumb && (
        <button
          type="button"
          data-yard-photo-trigger
          aria-label={`Inspect photo of ${titleParts.full}`}
          className="group/photo relative shrink-0 cursor-zoom-in self-start rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {thumb}
        </button>
      )}
      {!thumb && standIn && (
        <div className="border-border relative aspect-[4/3] w-24 shrink-0 self-start overflow-hidden rounded-lg border sm:w-32">
          <StandIn size="thumb" car={standIn} />
        </div>
      )}
      <div className="grid min-w-0 flex-1 grid-cols-1 content-start sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-x-6">
        <div className="col-start-1 row-start-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="text-foreground text-[0.975rem] leading-snug font-semibold tracking-tight text-balance sm:text-base">
            {listing ? (
              <a
                href={listing.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                data-yard-listing
                title={listing.explanation}
                aria-label={
                  listing.explanation
                    ? `${titleParts.full} (${listing.label}, opens in a new tab). ${listing.explanation}`
                    : `${titleParts.full} (opens yard listing in a new tab)`
                }
                className="underline-offset-4 transition-colors hover:underline focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {titleContent}
              </a>
            ) : thumb ? (
              <button
                type="button"
                data-yard-photo-open
                className="cursor-pointer text-left underline-offset-4 transition-colors hover:underline focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {titleContent}
              </button>
            ) : (
              titleContent
            )}
          </h3>
          {isFresh && (
            <span className="inline-flex shrink-0 items-center rounded-full border border-emerald-500/25 bg-emerald-500/12 px-2 py-0.5 text-xs leading-tight font-medium text-emerald-700 dark:text-emerald-400">
              New
            </span>
          )}
        </div>
        {yard && yardDisplay?.yard && (
          <p className="text-muted-foreground col-start-1 mt-0.5 text-sm leading-snug">
            <a
              className="text-foreground decoration-border hover:decoration-foreground font-medium underline underline-offset-4 transition-colors"
              href={yard.href}
            >
              {yardDisplay.yard}
            </a>
            {yardDisplay.suffix && <span>{yardDisplay.suffix}</span>}
          </p>
        )}
        {location && (
          <p className="text-foreground col-start-1 mt-1 text-sm leading-snug font-semibold tabular-nums">
            {location}
          </p>
        )}
        {detailLine && (
          <p className="text-muted-foreground col-start-1 mt-1 text-sm leading-relaxed tabular-nums">
            {detailLine}
          </p>
        )}
        {dateText && (
          <p
            className={
              "col-start-1 mt-1 text-sm leading-snug whitespace-nowrap tabular-nums sm:col-start-2 sm:row-start-1 sm:mt-0 sm:self-baseline sm:justify-self-end " +
              (stale ? "font-medium text-amber-800 dark:text-amber-400" : "text-muted-foreground")
            }
          >
            {dateText}
          </p>
        )}
        {(vin || stock) && (
          <p className="text-muted-foreground col-start-1 mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs leading-relaxed tabular-nums">
            {vin && (
              <span className="whitespace-nowrap">
                VIN <span className="select-all">{vin}</span>
              </span>
            )}
            {stock && (
              <span className="whitespace-nowrap">
                Stock <span className="sr-only">number </span>
                {stock}
              </span>
            )}
          </p>
        )}
      </div>
    </li>
  );
}
