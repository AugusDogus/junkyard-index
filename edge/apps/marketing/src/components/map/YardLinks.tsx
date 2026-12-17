import { mapButton } from "./map-classes.ts";
import { ArrowUpRight, Mail, MapPin, Phone } from "lucide-react";
import type { ReactNode } from "react";
import type { MapYard } from "./yard-map-data.ts";
import { yardPhoneHref } from "../yard/phone.ts";
import { appleMapsUrl, googleDirectionsUrl } from "./map-directions.ts";

const linkClassName =
  "board-step pointer-events-auto text-ink-2 hover:text-ink focus-visible:outline-focus inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid";

export function YardLinks({ yard, tabIndex = 0 }: { yard: MapYard; tabIndex?: 0 | -1 }) {
  const phoneHref = yardPhoneHref(yard.phone);

  return (
    <div className="text-ink-2 pointer-events-none relative z-10 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {yard.path && (
        <a
          tabIndex={tabIndex}
          href={yard.path.href}
          aria-label={`Inventory at ${yard.name}`}
          className="board-step border-rule-strong bg-paper-2 text-ink hover:border-ink pointer-events-auto inline-flex min-h-7 shrink-0 items-center rounded-lg border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap outline-none focus-visible:outline-2 focus-visible:outline-solid"
        >
          Inventory
        </a>
      )}
      {yard.website && (
        <a
          tabIndex={tabIndex}
          href={yard.website.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${yard.website.kind === "provider" ? "Provider website" : "Website"} for ${yard.name} (opens in a new tab)`}
          className={linkClassName}
        >
          {yard.website.kind === "provider" ? "Provider" : "Website"}
          <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
        </a>
      )}
      <a
        tabIndex={tabIndex}
        href={googleDirectionsUrl(yard)}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Directions to ${yard.name} in ${yard.city}, ${yard.state} (opens in a new tab)`}
        className={linkClassName}
      >
        <MapPin className="size-3 shrink-0" aria-hidden="true" /> Maps
      </a>
      <a
        tabIndex={tabIndex}
        href={appleMapsUrl(yard)}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Apple Maps directions to ${yard.name} in ${yard.city}, ${yard.state} (opens in a new tab)`}
        className={linkClassName}
      >
        Apple
      </a>
      <div className="ml-auto flex items-center gap-1">
        {phoneHref && yard.phone && (
          <ContactTip tip={yard.phone}>
            <a
              className={mapButton("ghost", "pointer-events-auto size-9")}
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
              className={mapButton("ghost", "pointer-events-auto size-9")}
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
 * The phone number or email for its icon. On hover the browser shows its own
 * title tip; on keyboard focus this one shows at once, and Escape hides it
 * until focus leaves (WCAG 1.4.13). CSS and two handlers rather than a script
 * tooltip, because the directory renders every yard's links and a tooltip
 * component on each one cost hydration on every page view. It sits to the
 * left of the icon so the directory's scroll box never clips it.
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
        className="bg-ink text-paper pointer-events-none invisible absolute top-1/2 right-full z-20 mr-1 -translate-y-1/2 px-2 py-1 text-xs font-medium whitespace-nowrap group-focus-within/tip:visible group-data-dismissed/tip:invisible!"
      >
        {tip}
      </span>
    </span>
  );
}
