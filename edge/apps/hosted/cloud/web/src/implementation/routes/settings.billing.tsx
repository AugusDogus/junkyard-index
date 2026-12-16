import { createFileRoute } from "@tanstack/react-router";
import { BillingSettingsPage } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/billing")({
  head: () => ({
    meta: [
      { title: "Plan and billing settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: () => <BillingSettingsPage />,
});
