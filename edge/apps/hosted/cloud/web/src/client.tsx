import { startBuyerTelemetry } from "@junkyard-index/marketing/buyer-browser";
import { hydrateStart } from "@tanstack/react-start/client";
import { RouterProvider } from "@tanstack/react-router";
import { hydrateRoot } from "react-dom/client";

const token = import.meta.env.VITE_JUNKYARD_TELEMETRY_TOKEN;
const host = import.meta.env.VITE_JUNKYARD_TELEMETRY_HOST;

if (token) {
  const route = window.location.pathname === "/search" ? "/search" : "app";
  startBuyerTelemetry(token, route, host);
}

const router = await hydrateStart();

hydrateRoot(document, <RouterProvider router={router} />);
