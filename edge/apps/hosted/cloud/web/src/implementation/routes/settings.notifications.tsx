import { createFileRoute } from "@tanstack/react-router";
import { NotificationsSettingsPage } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/notifications")({
  head: () => ({
    meta: [
      { title: "Notification settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: () => <NotificationsSettingsPage />,
});
