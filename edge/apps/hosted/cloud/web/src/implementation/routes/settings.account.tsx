import { createFileRoute } from "@tanstack/react-router";
import { AccountSettingsPage } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/account")({
  head: () => ({
    meta: [
      { title: "Account settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: () => <AccountSettingsPage />,
});
