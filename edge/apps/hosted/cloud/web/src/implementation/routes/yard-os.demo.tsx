import { createFileRoute } from "@tanstack/react-router";
import { Option, Schema } from "effect";
import { resolvePresetFromQuery } from "../yard-os/sandbox-state.ts";
import { YardOsDemo } from "../yard-os/yard-os-demo.tsx";

const DemoSearch = Schema.Struct({
  yard: Schema.optionalKey(Schema.String),
});

const decodeDemoSearch = Schema.decodeUnknownOption(DemoSearch);

export const Route = createFileRoute("/yard-os/demo")({
  validateSearch: (raw) => {
    const parsed = decodeDemoSearch(raw);

    return Option.isSome(parsed) ? { yard: parsed.value.yard } : { yard: undefined };
  },
  head: () => ({
    meta: [
      { title: "Yard OS Scan-to-Web Intake Demo | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "theme-color", content: "#09090b" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black-translucent" },
      { name: "apple-mobile-web-app-title", content: "Yard OS" },
    ],
    links: [{ rel: "manifest", href: "/yard-os/manifest.webmanifest" }],
  }),
  component: YardOsDemoRoute,
});

function YardOsDemoRoute() {
  const { yard } = Route.useSearch();

  return <YardOsDemo initialPreset={resolvePresetFromQuery(yard)} />;
}
