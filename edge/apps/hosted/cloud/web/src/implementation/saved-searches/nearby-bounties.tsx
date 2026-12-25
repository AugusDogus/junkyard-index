import { formatUsd } from "@junkyard-index/hosted-cloud-web/bounties";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@junkyard-index/marketing/ui/card";
import { NearbySavedSearchBounty } from "@junkyard-index/search/saved-search";
import { Option, Schema } from "effect";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";

const decode = Schema.decodeUnknownOption(Schema.Array(NearbySavedSearchBounty));

/** Loads after the page, since finding donor cars near the account can take seconds. */
export function NearbyBounties() {
  const [bounties, setBounties] = useState<readonly NearbySavedSearchBounty[]>([]);

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/dashboard/saved-searches?view=nearby-bounties", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => decode(response.ok ? await response.json() : []))
      .then((loaded) => setBounties(Option.getOrElse(loaded, () => [])))
      // The card is a suggestion. Without it the page is complete.
      .catch(() => undefined);

    return () => controller.abort();
  }, []);

  return <NearbyBountiesCard bounties={bounties} />;
}

export function NearbyBountiesCard({
  bounties,
}: {
  readonly bounties: readonly NearbySavedSearchBounty[];
}) {
  if (bounties.length === 0) return null;

  return (
    <Card size="sm" className="border-border/80 ring-border/80">
      <CardHeader className="gap-x-3">
        <CardTitle>Open parts requests near your yards</CardTitle>
        <CardDescription>
          Pull parts on your next yard trip and get paid via Stripe.
        </CardDescription>
        <CardAction>
          <a
            href="/bounties"
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap transition-colors"
          >
            All requests
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </a>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ul className="divide-border divide-y">
          {bounties.slice(0, 3).map((bounty) => {
            const years =
              bounty.yearMin === bounty.yearMax
                ? String(bounty.yearMin)
                : `${bounty.yearMin}-${bounty.yearMax}`;

            return (
              <li
                key={bounty.id}
                className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
              >
                <div className="min-w-0 flex-1">
                  <a
                    href={`/bounties?bounty=${encodeURIComponent(bounty.id)}`}
                    className="text-foreground hover:underline block truncate text-sm font-medium underline-offset-4"
                  >
                    {bounty.partName}
                  </a>
                  <p className="text-muted-foreground mt-0.5 truncate text-xs">
                    {years} {bounty.make} {bounty.model}
                    {bounty.distanceMiles !== null
                      ? ` · about ${bounty.distanceMiles} mi away`
                      : ""}
                  </p>
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <a
                    href={`/bounties?bounty=${encodeURIComponent(bounty.id)}`}
                    className="text-foreground hover:underline inline-flex items-center gap-1 font-mono text-sm font-semibold underline-offset-4"
                  >
                    {formatUsd(bounty.pullerPayoutCents)}
                    <ArrowUpRight aria-hidden="true" className="text-muted-foreground size-3.5" />
                  </a>
                  <p className="text-muted-foreground text-[11px]">
                    {bounty.shippingCents > 0
                      ? `+ ${formatUsd(bounty.shippingCents)} shipping`
                      : "net payout"}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
