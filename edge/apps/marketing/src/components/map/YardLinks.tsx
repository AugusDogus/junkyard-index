import { ArrowRight, ArrowUpRight, Globe, Mail, Navigation, Phone } from "lucide-react";
import type { ReactNode } from "react";
import type { MapYard } from "./yard-map-data.ts";
import { yardPhoneHref } from "../yard/phone.ts";
import { appleMapsUrl, googleDirectionsUrl } from "./map-directions.ts";
import { classes as cn } from "./map-classes.ts";

const iconLinkClassName =
  "pointer-events-auto text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:outline-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:outline-2 [&_svg]:size-4";

const textLinkClassName =
  "pointer-events-auto text-muted-foreground hover:text-foreground focus-visible:outline-ring inline-flex min-h-7 shrink-0 items-center gap-1 rounded-sm whitespace-nowrap underline-offset-4 outline-none hover:underline focus-visible:outline-2";

const inventoryClassName =
  "pointer-events-auto bg-primary text-primary-foreground hover:bg-primary/85 focus-visible:outline-ring inline-flex shrink-0 items-center gap-1 rounded-md font-medium whitespace-nowrap transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2";

/**
 * A yard's links. `compact` is a directory row: the inventory link and quiet
 * icon actions, so each row stays scannable. `full` is the open yard's card,
 * with every way to reach the yard spelled out.
 */
export function YardLinks({
  yard,
  tabIndex = 0,
  variant,
}: {
  yard: MapYard;
  tabIndex?: 0 | -1;
  variant: "compact" | "full";
}) {
  const phoneHref = yardPhoneHref(yard.phone);
  const websiteLabel = yard.website?.kind === "provider" ? "Provider site" : "Website";
  const place = `${yard.name} in ${yard.city}, ${yard.state}`;

  if (variant === "full") {
    return (
      <div className="flex flex-col gap-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-end gap-2">
          <a
            tabIndex={tabIndex}
            href={googleDirectionsUrl(yard)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Directions to ${place} (opens in a new tab)`}
            className="border-border bg-background hover:bg-muted text-foreground focus-visible:outline-ring inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium transition-colors outline-none focus-visible:outline-2"
          >
            <Navigation className="size-3.5" aria-hidden="true" />
            Directions
          </a>
          {yard.path && (
            <a
              tabIndex={tabIndex}
              href={yard.path.href}
              aria-label={`Inventory at ${yard.name}`}
              className={cn(inventoryClassName, "h-8 px-3 text-sm")}
            >
              View inventory
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </a>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <a
            tabIndex={tabIndex}
            href={appleMapsUrl(yard)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Apple Maps directions to ${place} (opens in a new tab)`}
            className={textLinkClassName}
          >
            Apple Maps
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </a>
          {yard.website && (
            <a
              tabIndex={tabIndex}
              href={yard.website.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${websiteLabel} for ${yard.name} (opens in a new tab)`}
              className={textLinkClassName}
            >
              {websiteLabel}
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </a>
          )}
          {phoneHref && yard.phone && (
            <a
              tabIndex={tabIndex}
              href={phoneHref}
              aria-label={`Call ${yard.name}: ${yard.phone}`}
              className={cn(textLinkClassName, "tabular-nums")}
            >
              <Phone className="size-3" aria-hidden="true" />
              {yard.phone}
            </a>
          )}
          {yard.email && (
            <a
              tabIndex={tabIndex}
              href={`mailto:${encodeURIComponent(yard.email)}`}
              aria-label={`Email ${yard.name}: ${yard.email}`}
              className={textLinkClassName}
            >
              <Mail className="size-3" aria-hidden="true" />
              Email
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none relative z-10 flex items-center gap-1 text-xs">
      {yard.path && (
        <a
          tabIndex={tabIndex}
          href={yard.path.href}
          aria-label={`Inventory at ${yard.name}`}
          className="bg-secondary text-secondary-foreground hover:bg-secondary/70 focus-visible:outline-ring pointer-events-auto mr-auto inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2.5 text-xs font-medium whitespace-nowrap ring-1 ring-foreground/10 transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Inventory
          <ArrowRight className="size-3" aria-hidden="true" />
        </a>
      )}
      <div className={cn("flex items-center", !yard.path && "ml-auto")}>
        <ContactTip tip="Directions">
          <a
            tabIndex={tabIndex}
            href={googleDirectionsUrl(yard)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Directions to ${place} (opens in a new tab)`}
            className={iconLinkClassName}
          >
            <Navigation aria-hidden="true" />
          </a>
        </ContactTip>
        {yard.website && (
          <ContactTip tip={websiteLabel}>
            <a
              tabIndex={tabIndex}
              href={yard.website.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${websiteLabel} for ${yard.name} (opens in a new tab)`}
              className={iconLinkClassName}
            >
              <Globe aria-hidden="true" />
            </a>
          </ContactTip>
        )}
        {phoneHref && yard.phone && (
          <ContactTip tip={yard.phone}>
            <a
              className={iconLinkClassName}
              tabIndex={tabIndex}
              href={phoneHref}
              aria-label={`Call ${yard.name}: ${yard.phone}`}
            >
              <Phone aria-hidden="true" />
            </a>
          </ContactTip>
        )}
        {yard.email && (
          <ContactTip tip={yard.email}>
            <a
              className={iconLinkClassName}
              tabIndex={tabIndex}
              href={`mailto:${encodeURIComponent(yard.email)}`}
              aria-label={`Email ${yard.name}: ${yard.email}`}
            >
              <Mail aria-hidden="true" />
            </a>
          </ContactTip>
        )}
      </div>
    </div>
  );
}

/**
 * The label for an icon link. On hover the browser shows its own title tip;
 * on keyboard focus this one shows at once, and Escape hides it until focus
 * leaves (WCAG 1.4.13). CSS and two handlers rather than a script tooltip,
 * because the directory renders every yard's links and a tooltip component
 * on each one cost hydration on every page view. It sits to the left of the
 * icon so the directory's scroll box never clips it.
 */
function ContactTip({ tip, children }: { tip: string; children: ReactNode }) {
  return (
    <span
      className="group/tip relative"
      title={tip}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.currentTarget.dataset.dismissed = "";
        }
      }}
      onBlur={(event) => {
        delete event.currentTarget.dataset.dismissed;
      }}
    >
      {children}
      <span
        aria-hidden="true"
        className="bg-foreground text-background pointer-events-none invisible absolute top-1/2 right-full z-20 mr-1 -translate-y-1/2 rounded-md px-2 py-1 text-xs font-medium whitespace-nowrap group-focus-within/tip:visible group-data-dismissed/tip:invisible!"
      >
        {tip}
      </span>
    </span>
  );
}
