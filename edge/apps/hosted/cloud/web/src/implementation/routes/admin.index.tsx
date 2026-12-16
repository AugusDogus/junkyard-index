import { createFileRoute } from "@tanstack/react-router";
import { AdminOverviewPage, loadAdminDashboard } from "../admin/workspace.tsx";

export const Route = createFileRoute("/admin/")({
  loader: () => loadAdminDashboard(),
  head: () => ({
    meta: [
      { title: "Admin | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: AdminOverview,
});

function AdminOverview() {
  const initialLoad = Route.useLoaderData();

  return <AdminOverviewPage initialLoad={initialLoad} />;
}
