import { createFileRoute } from "@tanstack/react-router";
import { AdminAlertsPage, loadAdminDashboard } from "../admin/workspace.tsx";

export const Route = createFileRoute("/admin/alerts")({
  loader: () => loadAdminDashboard(),
  head: () => ({
    meta: [
      { title: "Alerts & search | Admin | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: AdminAlerts,
});

function AdminAlerts() {
  const initialLoad = Route.useLoaderData();

  return <AdminAlertsPage initialLoad={initialLoad} />;
}
