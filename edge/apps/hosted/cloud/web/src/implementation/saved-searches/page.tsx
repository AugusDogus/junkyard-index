import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { useLocation, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import {
  LocationSettingsCard,
  SettingsShell,
  type SettingsLoadState,
} from "../settings/workspace.tsx";
import { useSavedSearches, type SavedSearchLoad } from "./client.ts";
import { SavedEditor } from "./editor.tsx";
import { NearbyBounties } from "./nearby-bounties.tsx";
import { SavedRows } from "./rows.tsx";
import "./saved-searches.css";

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
              Subscription active. Every result, all filters, and unlimited saved searches are
              unlocked.
            </p>
            <p className="text-muted-foreground text-xs">
              {model.searches.length === 0
                ? model.tier === "unconfirmed"
                  ? "Refresh this page if your updated plan does not appear yet."
                  : model.tier === "full"
                    ? "Enter the vehicle you are watching below to turn on daily email or Discord arrival alerts."
                    : "Enter the vehicle you are watching below to save your first search."
                : "Manage your saved searches below or jump back into inventory search."}
            </p>
          </div>
          {model.searches.length > 0 && (
            <a href="/search" className={buttonVariants({ size: "sm" })}>
              Browse inventory
            </a>
          )}
        </div>
      )}
      <div className="saved-page !m-0 !max-w-none !p-0">
        <SavedRows model={model} client={client} checkoutSuccess={checkoutSuccess} />
      </div>
      <NearbyBounties />
      <LocationSettingsCard {...(initialSettings ? { initialLoad: initialSettings } : undefined)} />
    </SettingsShell>
  );
}
