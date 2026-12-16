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

  return (
    <SettingsShell
      active="/settings/searches"
      title="Searches"
      description="Keep track of the vehicles you’re looking for, including those that haven’t arrived yet."
    >
      <div className="saved-page !m-0 !max-w-none !p-0">
        <SavedRows model={model} client={client} />
      </div>
      <LocationSettingsCard {...(initialSettings ? { initialLoad: initialSettings } : undefined)} />
    </SettingsShell>
  );
}
