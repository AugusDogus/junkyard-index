import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("../sentry.server.config");
    const start = process.env.BUYER_SSR_WITNESS_START_UTC;
    if (start)
      (await import("./server/install-ssr-witness")).installSsrWitness(start);
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
