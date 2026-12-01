import { ssrShadowSchedule } from "./lib/search-shadow-window";
import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("../sentry.server.config");
    const start = ssrShadowSchedule();
    if (start)
      (await import("./server/install-ssr-witness")).installSsrWitness(start);
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
