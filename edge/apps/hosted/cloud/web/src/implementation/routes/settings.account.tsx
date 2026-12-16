import { createFileRoute } from "@tanstack/react-router";
import { AccountSettingsPage, loadAccountSettings } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/account")({
  loader: () => loadAccountSettings(),
  head: () => ({
    meta: [
      { title: "Account settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: AccountSettings,
});

function AccountSettings() {
  const initialLoad = Route.useLoaderData();

  return <AccountSettingsPage initialLoad={initialLoad} />;
}
