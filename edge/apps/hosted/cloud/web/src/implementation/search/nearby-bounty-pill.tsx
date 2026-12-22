import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Result, Schema } from "effect";
import { Wrench } from "lucide-react";
import { useEffect, useState } from "react";

const NearbyBountyResponse = Schema.Struct({
  count: Schema.Natural,
  maxBountyCents: Schema.Natural,
  maxPullerPayoutCents: Schema.optionalKey(Schema.Natural),
  topBounty: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      bountyCents: Schema.Natural,
      pullerPayoutCents: Schema.optionalKey(Schema.Natural),
    }),
  ),
});

export type NearbyBountyPillData = typeof NearbyBountyResponse.Type;

function formatWholeDollars(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function buildNearbyBountyPill(
  data: NearbyBountyPillData,
  zipCode: string,
  radiusMiles = 50,
): { readonly label: string; readonly href: string } | null {
  if (data.count < 1) return null;

  const params = new URLSearchParams({
    zip: zipCode,
    radius: String(radiusMiles),
  });

  if (data.count === 1 && data.topBounty) {
    params.set("bounty", data.topBounty.id);
    const payoutCents = data.topBounty.pullerPayoutCents ?? data.topBounty.bountyCents;

    return {
      label: `${formatWholeDollars(payoutCents)} pull near ${zipCode}`,
      href: `/bounties?${params.toString()}`,
    };
  }

  const maxPayoutCents = data.maxPullerPayoutCents ?? data.maxBountyCents;

  return {
    label: `${data.count} pulls near ${zipCode} · up to ${formatWholeDollars(maxPayoutCents)}`,
    href: `/bounties?${params.toString()}`,
  };
}

export function NearbyBountyPillView({
  data,
  zipCode,
  radiusMiles = 50,
  onClick,
}: {
  readonly data: NearbyBountyPillData | null;
  readonly zipCode: string | null;
  readonly radiusMiles?: number;
  readonly onClick?: () => void;
}) {
  if (!data || !zipCode) return null;

  const pill = buildNearbyBountyPill(data, zipCode, radiusMiles);

  if (!pill) return null;

  return (
    <a href={pill.href} className="guest-nearby-bounty-pill" onClick={onClick}>
      <Wrench aria-hidden="true" className="size-3 shrink-0" />
      <span>{pill.label}</span>
    </a>
  );
}

export function NearbyBountyPill({
  origin,
  zipCode,
}: {
  readonly origin: { readonly lat: number; readonly lng: number } | null;
  readonly zipCode: string | null;
}) {
  const [data, setData] = useState<NearbyBountyPillData | null>(null);
  const latKey = origin ? origin.lat.toFixed(2) : null;
  const lngKey = origin ? origin.lng.toFixed(2) : null;

  useEffect(() => {
    if (!latKey || !lngKey || !zipCode) {
      setData(null);

      return;
    }

    const controller = new AbortController();

    const params = new URLSearchParams({
      lat: latKey,
      lng: lngKey,
      zip: zipCode,
      radius: "50",
    });

    fetch(`/api/bounties/nearby?${params.toString()}`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((raw) => {
        if (controller.signal.aborted || !raw) return;
        const decoded = Schema.decodeUnknownResult(NearbyBountyResponse)(raw);
        setData(Result.isSuccess(decoded) ? decoded.success : null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setData(null);
      });

    return () => controller.abort();
  }, [latKey, lngKey, zipCode]);

  return (
    <NearbyBountyPillView
      data={data}
      zipCode={zipCode}
      onClick={() => {
        if (!data || data.count < 1) return;
        recordBuyerEvent({
          event: "nearby_bounty_pill_clicked",
          properties: {
            bounty_count: data.count,
            max_bounty_cents: data.maxBountyCents,
            radius_miles: 50,
          },
        });
      }}
    />
  );
}
