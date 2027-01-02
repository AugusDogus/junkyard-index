import { startBuyerTelemetry } from "@junkyard-index/marketing/buyer-browser";
import { reloadGuestPageAfterSignIn } from "@junkyard-index/marketing/header-account";
import { registerJunkyardWebMcp } from "@junkyard-index/marketing/webmcp";
import { hydrateStart } from "@tanstack/react-start/client";
import { RouterProvider } from "@tanstack/react-router";
import { hydrateRoot } from "react-dom/client";

registerJunkyardWebMcp();

reloadGuestPageAfterSignIn();

const token = import.meta.env.VITE_JUNKYARD_TELEMETRY_TOKEN;
const host = import.meta.env.VITE_JUNKYARD_TELEMETRY_HOST;

if (token) {
  const route = window.location.pathname === "/search" ? "/search" : "app";
  startBuyerTelemetry(token, route, host);
}

const router = await hydrateStart();

router.subscribe("onRendered", () => {
  document.documentElement.dataset["jyiRouterRendered"] = "true";
});

hydrateRoot(document, <RouterProvider router={router} />);
