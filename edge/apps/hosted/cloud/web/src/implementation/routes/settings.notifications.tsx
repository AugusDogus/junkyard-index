import { createFileRoute } from "@tanstack/react-router";
import { loadAccountSettings, NotificationsSettingsPage } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/notifications")({
  loader: () => loadAccountSettings(),
  head: () => ({
    meta: [
      { title: "Notification settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: NotificationsSettings,
});

function NotificationsSettings() {
  const initialLoad = Route.useLoaderData();

  return <NotificationsSettingsPage initialLoad={initialLoad} />;
}
