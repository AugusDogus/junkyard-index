import { CALL_BEFORE_YOU_GO_COPY } from "@junkyard-index/inventory/yard-freshness";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { listingLink } from "./listing-link.ts";
import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { siteOrigin } from "../../content/site-origin.ts";

type Row = NonNullable<ReturnType<typeof YardPage.document>>["page"]["vehicles"][number];

function ExternalArrow() {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none size-3.5 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M7 7h10v10M7 17 17 7" />
    </svg>
  );
}

function photo(src: string) {
  const target = YardPhotoRelay.wsrvSource(src, siteOrigin);

  const proxy =
    target === null
      ? src
      : "https://wsrv.nl/?" +
        new URLSearchParams({ url: target, w: "256", q: "75", output: "webp" });

  return (
    <div className="border-border bg-muted relative aspect-[4/3] w-24 shrink-0 self-start overflow-hidden rounded-lg border sm:w-32">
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
  callBeforeYouGo = false,
  layout = "columns",
  yard,
}: {
  vehicle: Row;
  source: IngestionSource;
  badgesUntil: number | null;
  stale: string | null;
  callBeforeYouGo?: boolean;
  layout?: "stacked" | "columns";
  yard?: { name: string; href: string; place: string };
}) {
  const columns = layout === "columns";
  const v = vehicle;
  const title = v.title;

  const prefix = { yard: "In the yard since ", observed: "Seen ", "first-seen": "First seen " };
  const added = prefix[v.addedBy] + YardPage.date(v.addedAt);

  const details = [
    v.color,
    v.engine,
    v.sourceModel && v.sourceModel !== v.model ? "Yard model: " + v.sourceModel : null,
    added,
  ].filter((item): item is string => Boolean(item));

  const location = [
    v.row && !/^0+$/u.test(v.row) ? "Row " + v.row : null,
    v.section ? "Section " + v.section : null,
    v.space ? "Space " + v.space : null,
  ]
    .filter(Boolean)
    .join(", ");

  const isFresh =
    badgesUntil !== null &&
    v.addedBy !== "first-seen" &&
    v.addedAt >= badgesUntil - 7 * 86400000 &&
    v.addedAt <= badgesUntil;

  const url = listingLink({ source, detailsUrl: v.detailsUrl });
  const rawPhoto = v.imageUrl?.trim() || null;
  const thumb = rawPhoto ? photo(rawPhoto) : null;

  return (
    <li
      data-yard-vehicle-row
      className={
        "flex gap-3.5 py-4 [content-visibility:auto] sm:gap-5 " +
        (columns
          ? "[contain-intrinsic-size:auto_7.5rem] sm:[contain-intrinsic-size:auto_5.25rem]"
          : "[contain-intrinsic-size:auto_9rem] sm:[contain-intrinsic-size:auto_6.5rem]")
      }
    >
      {thumb && (
        <button
          type="button"
          data-yard-photo-trigger
          aria-label={`Inspect photo of ${title}`}
          className="group/photo relative shrink-0 cursor-zoom-in self-start rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {thumb}
        </button>
      )}
      <div
        className={
          "flex min-w-0 flex-1 flex-col gap-2 " +
          (columns
            ? "sm:flex-row sm:items-start sm:justify-between sm:gap-6"
            : "md:flex-row md:items-start md:justify-between md:gap-6")
        }
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-foreground text-[0.975rem] leading-snug font-semibold tracking-tight sm:text-base">
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  data-yard-listing
                  className="underline-offset-4 transition-colors hover:underline"
                >
                  {title}
                </a>
              ) : thumb ? (
                <button
                  type="button"
                  data-yard-photo-open
                  className="cursor-pointer text-left underline-offset-4 transition-colors hover:underline focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {title}
                </button>
              ) : (
                title
              )}
            </h3>
            {isFresh && (
              <span className="inline-flex shrink-0 items-center rounded-full border border-emerald-500/25 bg-emerald-500/12 px-2 py-0.5 text-xs leading-tight font-medium text-emerald-700 dark:text-emerald-400">
                New
              </span>
            )}
            {location && (
              <span className="border-border bg-muted text-foreground inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-xs leading-tight font-medium tabular-nums">
                {location}
              </span>
            )}
          </div>
          {yard && (
            <p className="text-muted-foreground mt-1 flex flex-wrap items-baseline gap-x-1.5 text-sm">
              <a
                className="text-foreground decoration-border hover:decoration-foreground font-medium underline underline-offset-4 transition-colors"
                href={yard.href}
              >
                {yard.name}
              </a>
              <span aria-hidden="true">·</span>
              <span>{yard.place}</span>
            </p>
          )}
          {details.length > 0 && (
            <p className="text-muted-foreground mt-1 text-sm leading-relaxed tabular-nums">
              {details.map((detail, index) => (
                <span key={detail}>
                  {index > 0 && (
                    <span aria-hidden="true" className="text-muted-foreground/60 mx-1.5">
                      ·
                    </span>
                  )}
                  {detail}
                </span>
              ))}
            </p>
          )}
          {stale && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex items-center rounded-md border border-amber-600/30 bg-amber-500/12 px-2 py-0.5 text-xs font-medium text-amber-800 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300">
                {stale}
              </span>
              {callBeforeYouGo && (
                <span className="text-muted-foreground text-xs font-medium">
                  {CALL_BEFORE_YOU_GO_COPY}
                </span>
              )}
            </div>
          )}
        </div>
        <div
          className={
            "text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs " +
            (columns
              ? "sm:shrink-0 sm:flex-col sm:items-end sm:gap-1 sm:text-right"
              : "md:shrink-0 md:flex-col md:items-end md:gap-1 md:text-right")
          }
        >
          <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
            VIN <span className="text-foreground/85 select-all">{v.vin}</span>
          </span>
          {v.stockNumber && <span className="font-mono tabular-nums">Stock #{v.stockNumber}</span>}
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="text-foreground decoration-border hover:decoration-foreground inline-flex min-h-8 items-center gap-1 font-medium underline underline-offset-4 transition-colors"
            >
              Yard listing
              <ExternalArrow />
              <span className="sr-only"> for the {title} (opens in a new tab)</span>
            </a>
          )}
        </div>
      </div>
    </li>
  );
}
