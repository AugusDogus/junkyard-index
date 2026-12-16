import { createFileRoute } from "@tanstack/react-router";
import { AdminSourcesPage, loadAdminDashboard } from "../admin/workspace.tsx";

export const Route = createFileRoute("/admin/sources")({
  loader: () => loadAdminDashboard(),
  head: () => ({
    meta: [
      { title: "Sources | Admin | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: AdminSources,
});

function AdminSources() {
  const initialLoad = Route.useLoaderData();

  return <AdminSourcesPage initialLoad={initialLoad} />;
}
