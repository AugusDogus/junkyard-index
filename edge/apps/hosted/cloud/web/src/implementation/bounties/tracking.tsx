import { ArrowUpRight } from "lucide-react";
import { useRef } from "react";
import { CopyButton } from "./copy-button.tsx";

const CARRIERS = [
  {
    name: /\busps\b|\bu\.?s\.? postal\b|\bpriority mail\b/iu,
    url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=",
  },
  { name: /\bups\b/iu, url: "https://www.ups.com/track?tracknum=" },
  { name: /\bfed\s?ex\b/iu, url: "https://www.fedex.com/fedextrack/?trknbr=" },
  { name: /\bdhl\b/iu, url: "https://www.dhl.com/us-en/home/tracking.html?tracking-id=" },
] as const;

/** The carrier's own tracking page, or null when the carrier or number is not one we know how to link. */
export function trackingUrl(carrier: string, trackingNumber: string): string | null {
  const known = CARRIERS.find(({ name }) => name.test(carrier));
  const number = trackingNumber.replace(/[\s-]/gu, "");

  return known && /^[a-z0-9]{8,40}$/iu.test(number) ? known.url + number : null;
}

export function Tracking({
  carrier,
  trackingNumber,
}: {
  readonly carrier: string;
  readonly trackingNumber: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const url = trackingUrl(carrier, trackingNumber);

  return (
    <div className="tracking">
      <div className="min-w-0">
        <p className="text-muted-foreground text-xs">{carrier} tracking number</p>
        <code ref={ref} data-ph-mask="" className="ph-no-capture tracking-number">
          {trackingNumber}
        </code>
      </div>
      <div className="handoff-actions">
        {url !== null && (
          // The address holds the number, so click tracking skips the link.
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="ph-no-capture bounties-btn bounties-btn-touch"
          >
            Track it
            <ArrowUpRight aria-hidden="true" className="size-4" />
            <span className="sr-only">Opens the carrier’s page in a new tab</span>
          </a>
        )}
        <CopyButton
          text={trackingNumber}
          label="Copy"
          what="tracking number"
          selectText={() => {
            if (ref.current) window.getSelection()?.selectAllChildren(ref.current);
          }}
        />
      </div>
    </div>
  );
}
