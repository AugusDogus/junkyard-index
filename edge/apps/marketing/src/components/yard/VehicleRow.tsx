import { YardPage } from "@junkyard-index/inventory/yard-page";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { listingLink } from "./listing-link.ts";
import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { siteOrigin } from "../../content/site-origin.ts";

type Row = NonNullable<ReturnType<typeof YardPage.document>>["page"]["vehicles"][number];

function photo(src: string) {
  const target = YardPhotoRelay.wsrvSource(src, siteOrigin);

  const proxy =
    target === null
      ? src
      : "https://wsrv.nl/?" +
        new URLSearchParams({ url: target, w: "256", q: "75", output: "webp" });

  return (
    <div className="border-rule-strong bg-paper-2 relative aspect-[4/3] w-24 shrink-0 self-start overflow-hidden border sm:w-[8.25rem]">
      <span
        aria-hidden="true"
        data-photo-loading
        className="bg-rule/60 absolute inset-0 animate-pulse"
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
        className="relative size-full object-cover"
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
  yard,
}: {
  vehicle: Row;
  source: IngestionSource;
  badgesUntil: number | null;
  stale: string | null;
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
  ].filter(Boolean);

  const location = [
    v.row && !/^0+$/u.test(v.row) ? "Row " + v.row : null,
    v.section ? "Section " + v.section : null,
    v.space ? "Space " + v.space : null,
  ]
    .filter(Boolean)
    .join(", ");

  const url = listingLink({ source, detailsUrl: v.detailsUrl });
  const thumb = v.imageUrl?.trim() ? photo(v.imageUrl) : null;

  return (
    <li
      className={
        "flex gap-4 py-5 [content-visibility:auto] sm:gap-6 " +
        (columns
          ? "[contain-intrinsic-size:auto_10rem] lg:[contain-intrinsic-size:auto_6.25rem]"
          : "[contain-intrinsic-size:auto_14rem] lg:[contain-intrinsic-size:auto_10rem]")
      }
    >
      {thumb && url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          aria-hidden="true"
          tabIndex={-1}
          className="shrink-0 self-start"
        >
          {thumb}
        </a>
      ) : (
        thumb
      )}
      <div
        className={
          "grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-y-2 " +
          (columns
            ? "lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-x-6"
            : "")
        }
      >
        <div className="min-w-0">
          <div className="flex items-start gap-3">
            <h3 className="min-w-0 flex-1 text-[1.0625rem] leading-snug font-medium tracking-[-0.01em]">
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="board-step hover:text-signal underline-offset-4 hover:underline"
                >
                  {title}
                </a>
              ) : (
                title
              )}
            </h3>
            {badgesUntil !== null &&
              v.addedBy !== "first-seen" &&
              v.addedAt >= badgesUntil - 7 * 86400000 &&
              v.addedAt <= badgesUntil && (
                <span className="border-signal text-signal shrink-0 border px-1.5 text-xs leading-5 font-medium">
                  New
                </span>
              )}
          </div>
          {yard && (
            <p className="text-ink-3 mt-1 text-sm">
              <a
                className="board-step text-ink hover:text-signal underline underline-offset-4"
                href={yard.href}
              >
                {yard.name}
              </a>
              <span className="block">{yard.place}</span>
            </p>
          )}
          {stale && (
            <p className="border-warning text-warning mt-2 inline-block border px-1.5 py-0.5 text-xs font-medium">
              {stale}
            </p>
          )}
          {location && (
            <div className="mt-2">
              <p className="bg-ink text-paper inline-block px-2 py-0.5 text-sm font-medium tabular-nums">
                {location}
              </p>
            </div>
          )}
        </div>
        <ul
          className={
            "text-ink-2 flex flex-wrap gap-x-5 gap-y-0.5 text-sm tabular-nums " +
            (columns ? "lg:flex-col" : "")
          }
        >
          {details.map((detail) => (
            <li key={detail}>{detail}</li>
          ))}
        </ul>
        <div
          className={
            "text-ink-3 flex flex-wrap items-center gap-x-5 gap-y-0.5 text-[0.8125rem] " +
            (columns ? "lg:flex-col lg:items-start" : "")
          }
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            VIN <span className="text-ink-2 select-all">{v.vin}</span>
          </span>
          {v.stockNumber && <span>Stock #{v.stockNumber}</span>}
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="board-step text-ink hover:text-signal inline-flex min-h-11 items-center gap-1 font-medium underline"
            >
              Yard listing
              <span aria-hidden="true" className="icon-arrow-up-right size-3.5" />
              <span className="sr-only"> for the {title} (opens in a new tab)</span>
            </a>
          )}
        </div>
      </div>
    </li>
  );
}
