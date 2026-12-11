import { createFileRoute } from "@tanstack/react-router";
import { AccountSavedSearches } from "../saved-searches/page.tsx";

export const Route = createFileRoute("/saved-searches/$id/edit")({
  head: () => ({
    meta: [
      { title: "Edit saved search | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: SavedSearch,
});

function SavedSearch() {
  const { id } = Route.useParams();

  return <AccountSavedSearches id={id} />;
}
