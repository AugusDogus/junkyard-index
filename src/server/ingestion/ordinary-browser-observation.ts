import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";

export type BrowserDocumentTrace = {
  sends: number;
  sentAt?: number;
  receivedAt?: number;
  finishedAt?: number;
  status?: number;
  browser?: { requestId: string; mimeType: string };
};

type Flight = {
  url: string;
  trace: BrowserDocumentTrace;
  requestId?: string;
};

/** Connect passive CDP evidence to the single document already dispatched by
 * Playwright. Cache, Service Worker, redirects and extra matching sends cannot
 * certify a winning supplier response. */
export async function observeOrdinaryBrowserPage(page: Page) {
  const session = await page.context().newCDPSession(page);
  const namespace = randomUUID();
  let active: Flight | undefined;

  session.on(
    "Network.requestWillBeSent",
    ({ requestId, request, redirectResponse }) => {
      const flight = active;
      if (!flight) return;
      if (flight.requestId !== requestId && request.url !== flight.url) return;
      if (
        request.url !== flight.url ||
        request.method !== "GET" ||
        redirectResponse
      ) {
        flight.trace.sends = Infinity;
        return;
      }
      flight.trace.sends++;
      flight.trace.sentAt = Date.now();
      flight.requestId = requestId;
    },
  );
  session.on("Network.requestServedFromCache", ({ requestId }) => {
    if (active?.requestId === requestId) active.trace.sends = Infinity;
  });

  session.on("Network.responseReceived", ({ requestId, response }) => {
    const flight = active;
    if (!flight || flight.requestId !== requestId) return;
    if (
      response.url !== flight.url ||
      response.fromDiskCache ||
      response.fromServiceWorker ||
      response.fromPrefetchCache ||
      !response.remoteIPAddress
    ) {
      flight.trace.sends = Infinity;
      return;
    }
    flight.trace.status = response.status;
    flight.trace.receivedAt = Date.now();
    flight.trace.browser = {
      requestId: namespace + ":" + requestId,
      mimeType: response.mimeType,
    };
  });
  await session.send("Network.enable");
  return (url: string) => {
    const trace: BrowserDocumentTrace = { sends: 0 };
    active = { url, trace };
    return trace;
  };
}
