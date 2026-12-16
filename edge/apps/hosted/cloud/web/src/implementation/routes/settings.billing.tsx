import { createFileRoute } from "@tanstack/react-router";
import { BillingSettingsPage, loadAccountSettings } from "../settings/workspace.tsx";

export const Route = createFileRoute("/settings/billing")({
  loader: () => loadAccountSettings(),
  head: () => ({
    meta: [
      { title: "Plan and billing settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: BillingSettings,
});

function BillingSettings() {
  const initialLoad = Route.useLoaderData();

  return <BillingSettingsPage initialLoad={initialLoad} />;
}
