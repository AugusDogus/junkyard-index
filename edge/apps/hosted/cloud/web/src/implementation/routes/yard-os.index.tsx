import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/yard-os/")({
  beforeLoad: ({ location }) => {
    throw redirect({
      href: "/yard-os/demo" + (location.searchStr || ""),
      statusCode: 307,
    });
  },
  component: () => null,
});
