import { createFileRoute } from "@tanstack/react-router";
import { YardOsLive } from "../yard-os/yard-os-live.tsx";

export const Route = createFileRoute("/yard-os/")({
  head: () => ({
    meta: [
      { title: "Yard OS Scan-to-Web Intake | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "theme-color", content: "#09090b" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black-translucent" },
      { name: "apple-mobile-web-app-title", content: "Yard OS" },
    ],
    links: [{ rel: "manifest", href: "/yard-os/manifest.webmanifest" }],
  }),
  component: YardOsLive,
});
