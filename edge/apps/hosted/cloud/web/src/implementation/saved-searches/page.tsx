import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { useLocation, useRouter } from "@tanstack/react-router";
import {
  LocationSettingsCard,
  SettingsShell,
  type SettingsLoadState,
} from "../settings/workspace.tsx";
import { useSavedSearches, type SavedSearchLoad } from "./client.ts";
import { SavedEditor } from "./editor.tsx";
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

  const close = () => {
    void router.navigate({
      href: params.get("from") === "search" ? "/search" : "/settings/searches",
    });
  };

  const state = client.load;

  if (state.kind === "loading")
    return (
      <main className="saved-page">
        <p role="status">Loading saved searches…</p>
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

  const checkoutSuccess = params.get("checkout") === "success";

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
          <a href="/search?advanced=1" className={buttonVariants({ size: "sm" })}>
            Create first search
          </a>
        </div>
      )}
      <div className="saved-page !m-0 !max-w-none !p-0">
        <SavedRows model={model} client={client} />
      </div>
      <LocationSettingsCard {...(initialSettings ? { initialLoad: initialSettings } : undefined)} />
    </SettingsShell>
  );
}
