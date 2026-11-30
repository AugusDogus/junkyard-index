import { createFileRoute } from "@tanstack/react-router";
import { AccountSavedSearches } from "../saved-searches/page.tsx";

export const Route = createFileRoute("/settings/searches")({
  head: () => ({
    meta: [
      { title: "Search settings | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: () => <AccountSavedSearches />,
});
