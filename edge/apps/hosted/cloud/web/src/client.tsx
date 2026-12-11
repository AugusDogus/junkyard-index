import { startBuyerTelemetry } from "@junkyard-index/marketing/buyer-browser";
import { hydrateStart } from "@tanstack/react-start/client";
import { RouterProvider } from "@tanstack/react-router";
import { hydrateRoot } from "react-dom/client";

const token = import.meta.env.VITE_JUNKYARD_TELEMETRY_TOKEN;

if (token && window.location.pathname === "/search") startBuyerTelemetry(token, "/search");

const router = await hydrateStart();

hydrateRoot(document, <RouterProvider router={router} />);
