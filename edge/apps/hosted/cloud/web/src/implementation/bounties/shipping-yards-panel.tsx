import type { BountyShippingYard } from "@junkyard-index/hosted-cloud-web/bounties";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { ArrowUpRight, Phone } from "lucide-react";
import { useEffect, useRef } from "react";

const TELEMETRY_SOURCES = new Set([
  "hollanderstores",
  "urgiis",
  "aviation",
  "beavers",
  "cars4parts",
  "hawaiiparts",
  "northwest",
  "jandj",
  "autorecycler",
] as const);

type TelemetrySource =
  | "hollanderstores"
  | "urgiis"
  | "aviation"
  | "beavers"
  | "cars4parts"
  | "hawaiiparts"
  | "northwest"
  | "jandj"
  | "autorecycler";

function toTelemetrySource(source: string): TelemetrySource | null {
  for (const allowed of TELEMETRY_SOURCES) {
    if (allowed === source) return allowed;
  }

  return null;
}

function toTelHref(phone: string): string | null {
  const digits = phone.replace(/\D/gu, "");

  if (digits.length < 7) return null;

  return `tel:${digits.length === 10 ? `+1${digits}` : digits}`;
}

export function ShippingYardsPanel({
  surface,
  yards,
  loading,
  hasZip,
  shownKey,
  prefix,
}: {
  readonly surface: "post_dialog" | "open_bounty";
  readonly yards: readonly BountyShippingYard[];
  readonly loading: boolean;
  readonly hasZip: boolean;
  readonly shownKey: string;
  readonly prefix?: string | undefined;
}) {
  const lastShownKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (loading || yards.length === 0) return;

    const dedupeKey = `${surface}:${shownKey}:${yards.length}:${hasZip ? "1" : "0"}`;

    if (lastShownKeyRef.current === dedupeKey) return;
    lastShownKeyRef.current = dedupeKey;

    recordBuyerEvent({
      event: "shipping_yards_shown",
      properties: {
        surface,
        yard_count: yards.length,
        has_zip: hasZip,
      },
    });
  }, [hasZip, loading, shownKey, surface, yards.length]);

  const trackClick = (action: "parts_link" | "phone", source: string, rank: number) => {
    const validSource = toTelemetrySource(source);

    if (!validSource) return;

    recordBuyerEvent({
      event: "shipping_yard_clicked",
      properties: {
        surface,
        action,
        source: validSource,
        rank,
      },
    });
  };

  if (loading) {
    return (
      <div
        className="bounty-shipping-panel"
        aria-busy="true"
        aria-label="Finding yards that ship parts"
      >
        <div className="bg-muted-foreground/15 h-3.5 w-3/4 animate-pulse rounded" />
        <div className="mt-2.5 flex flex-col gap-2">
          <div className="bg-muted-foreground/10 h-12 w-full animate-pulse rounded-md" />
          <div className="bg-muted-foreground/10 h-12 w-full animate-pulse rounded-md" />
        </div>
      </div>
    );
  }

  const lead =
    yards.length > 0
      ? "We don't have many pullers yet, so you may not get an offer. These yards may be able to help now."
      : "We don't have many pullers yet, so you may not get an offer.";

  return (
    <div className="bounty-shipping-panel">
      <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
        {prefix ? `${prefix} ${lead}` : lead}
      </p>

      {yards.length > 0 && (
        <ul className="bounty-shipping-list">
          {yards.map((yard, index) => {
            const place = [yard.city, yard.stateAbbr].filter(Boolean).join(", ");
            const carLabel = `${yard.vehicleCount} car${yard.vehicleCount === 1 ? "" : "s"}`;
            const telHref = yard.phone ? toTelHref(yard.phone) : null;
            const rank = index + 1;

            return (
              <li key={`${yard.source}:${yard.yardName}:${place}`} className="bounty-shipping-row">
                <div className="min-w-0">
                  <div className="text-foreground truncate text-sm font-medium">
                    {yard.yardName}
                  </div>
                  <div className="text-muted-foreground text-xs leading-snug tabular-nums">
                    {place}
                    {yard.distanceMiles !== null ? ` · ${yard.distanceMiles} mi` : ""} · {carLabel}{" "}
                    · <span className="whitespace-nowrap">Ships parts</span>
                  </div>
                </div>

                <div className="bounty-shipping-actions">
                  {yard.partsHref && (
                    <a
                      href={yard.partsHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="bounty-shipping-link"
                      onClick={() => trackClick("parts_link", yard.source, rank)}
                    >
                      <span>Parts page</span>
                      <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" />
                    </a>
                  )}
                  {yard.phone && telHref && (
                    <a
                      href={telHref}
                      className="bounty-shipping-link"
                      onClick={() => trackClick("phone", yard.source, rank)}
                    >
                      <Phone aria-hidden="true" className="size-3 shrink-0" />
                      <span className="tabular-nums">{yard.phone}</span>
                    </a>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
