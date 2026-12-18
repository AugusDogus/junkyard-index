import { createFileRoute } from "@tanstack/react-router";
import { loadPersonalInvite, PersonalInvitePage } from "../personal-invite/page.tsx";

export const Route = createFileRoute("/for/$token")({
  loader: ({ params }) => loadPersonalInvite(params.token),
  head: () => ({
    meta: [
      { title: "Your Junkyard Index Invite | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: PersonalInviteRoute,
});

function PersonalInviteRoute() {
  const data = Route.useLoaderData();

  return <PersonalInvitePage data={data} />;
}
