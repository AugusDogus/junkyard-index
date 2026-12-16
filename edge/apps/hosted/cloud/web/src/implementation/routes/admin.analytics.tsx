import { createFileRoute } from "@tanstack/react-router";
import { AdminAnalyticsPage, loadAdminDashboard } from "../admin/workspace.tsx";

export const Route = createFileRoute("/admin/analytics")({
  loader: () => loadAdminDashboard(),
  head: () => ({
    meta: [
      { title: "Analytics | Admin | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: AdminAnalytics,
});

function AdminAnalytics() {
  const initialLoad = Route.useLoaderData();

  return <AdminAnalyticsPage initialLoad={initialLoad} />;
}
