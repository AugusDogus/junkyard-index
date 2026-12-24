import { formatUsd } from "@junkyard-index/hosted-cloud-web/bounties";
import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@junkyard-index/marketing/ui/card";
import type { NearbySavedSearchBounty } from "@junkyard-index/search/saved-search";
import { useLocation, useRouter } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useEffect } from "react";
import {
  LocationSettingsCard,
  SettingsShell,
  type SettingsLoadState,
} from "../settings/workspace.tsx";
import { useSavedSearches, type SavedSearchLoad } from "./client.ts";
import { SavedEditor } from "./editor.tsx";
import { SavedRows } from "./rows.tsx";
import "./saved-searches.css";

function NearbyBountiesCard({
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
                    {bounty.distanceMiles !== null ? ` · ${bounty.distanceMiles} mi away` : ""}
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

export function AccountSavedSearches({
  id,
  initialSaved,
  initialSettings,
}: {
  readonly id?: string;
  readonly initialSaved?: SavedSearchLoad;
  readonly initialSettings?: SettingsLoadState;
}) {
  const location = useLocation();
  const router = useRouter();
  const params = new URLSearchParams(location.searchStr);
  const path = location.pathname + location.searchStr;
  const client = useSavedSearches(true, initialSaved);
  const checkoutSuccess = params.get("checkout") === "success";

  useEffect(() => {
    if (checkoutSuccess) IntentDrafts.clearPendingReturn();
  }, [checkoutSuccess]);

  const close = () => {
    void router.navigate({
      href: params.get("from") === "search" ? "/search" : "/settings/searches",
    });
  };

  const state = client.load;

  if (state.kind === "loading")
    return (
      <main className="saved-page" aria-busy="true" aria-label="Saved searches">
        <div className="grid gap-3">
          <div className="bg-muted h-6 w-40 animate-pulse rounded-md" />
          <div className="border-border bg-card grid gap-2 rounded-xl border p-5">
            <div className="bg-muted h-5 w-48 animate-pulse rounded-md" />
            <div className="bg-muted h-4 w-full max-w-md animate-pulse rounded-md" />
            <div className="bg-muted mt-1 h-9 w-36 animate-pulse rounded-lg" />
          </div>
        </div>
      </main>
    );

  if (state.kind === "failure")
    return (
      <main className="saved-page">
        <p role="alert">{state.failure.message}</p>
        {state.failure.status === 401 ? (
          <a href={"/auth/sign-in?returnTo=" + encodeURIComponent(path)}>Sign in</a>
        ) : (
          <button onClick={client.refresh}>Retry</button>
        )}
      </main>
    );

  if (state.value.owner === "vercel")
    return (
      <main className="saved-page">
        <a href={"https://junkyardindex.com" + path}>Continue to saved searches</a>
      </main>
    );
  const model = state.value;

  if (id) {
    const row = model.searches.find((value) => value.id === id);

    return (
      <main className="saved-page">
        {row ? (
          <SavedEditor
            key={row.id}
            mode={{ kind: "edit", row }}
            client={client}
            model={model}
            close={close}
            focusAlerts={params.get("focus") === "alerts"}
          />
        ) : (
          <>
            <h1>Saved search not found</h1>
            <p>It may have been deleted or belong to another account.</p>
            <button onClick={close}>Saved searches</button>
          </>
        )}
      </main>
    );
  }

  return (
    <SettingsShell
      active="/settings/searches"
      title="Searches"
      description="Keep track of the vehicles you’re looking for, including those that haven’t arrived yet."
    >
      {checkoutSuccess && (
        <div
          role="status"
          className="bg-card text-card-foreground flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm shadow-xs"
        >
          <div className="flex flex-col gap-0.5">
            <p className="font-medium">
              Subscription active. Full results, filters, and saved searches are unlocked.
            </p>
            <p className="text-muted-foreground text-xs">
              {model.tier === "full"
                ? "Create your first saved search below to turn on daily email or Discord arrival alerts."
                : "Create your first saved search below to keep your filters between visits."}
            </p>
          </div>
          <a href="/search?saveSearch=1" className={buttonVariants({ size: "sm" })}>
            Create first search
          </a>
        </div>
      )}
      <div className="saved-page !m-0 !max-w-none !p-0">
        <SavedRows model={model} client={client} />
      </div>
      {model.nearbyBounties && model.nearbyBounties.length > 0 && (
        <NearbyBountiesCard bounties={model.nearbyBounties} />
      )}
      <LocationSettingsCard {...(initialSettings ? { initialLoad: initialSettings } : undefined)} />
    </SettingsShell>
  );
}
