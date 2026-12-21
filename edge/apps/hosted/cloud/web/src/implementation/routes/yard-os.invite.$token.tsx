import { createFileRoute } from "@tanstack/react-router";
import { YardOsInvitePage } from "../yard-os/yard-os-invite.tsx";

export const Route = createFileRoute("/yard-os/invite/$token")({
  head: () => ({
    meta: [
      { title: "Join Yard OS | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: YardOsInviteRoute,
});

function YardOsInviteRoute() {
  const { token } = Route.useParams();

  return <YardOsInvitePage token={token} />;
}
