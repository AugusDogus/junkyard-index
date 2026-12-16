import { createFileRoute } from "@tanstack/react-router";
import { loadSavedSearches } from "../saved-searches/client.ts";
import { AccountSavedSearches } from "../saved-searches/page.tsx";
import { loadAccountSettings } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/searches")({
  loader: async () => {
    const [saved, settings] = await Promise.all([loadSavedSearches(), loadAccountSettings()]);

    return { saved, settings };
  },
  head: () => ({
    meta: [
      { title: "Search settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: SearchesSettings,
});

function SearchesSettings() {
  const { saved, settings } = Route.useLoaderData();

  return <AccountSavedSearches initialSaved={saved} initialSettings={settings} />;
}
