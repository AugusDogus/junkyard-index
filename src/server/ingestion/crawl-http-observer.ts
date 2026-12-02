import { subscribe } from "node:diagnostics_channel";
import { z } from "zod";
import {
  CrawlTraffic,
  bristolRequestOrigin,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";

const RequestEvent = z.object({ request: z.instanceof(Object) });
const Origin = z.object({ origin: z.union([z.string(), z.instanceof(URL)]) });
const ResponseEvent = z.object({
  response: z.object({
    statusCode: z.number().int().min(100).max(599),
    headers: z.array(z.union([z.string(), z.instanceof(Uint8Array)])),
  }),
});

const inFlight = new WeakMap<
  object,
  {
    traffic: CrawlTraffic;
    host: string;
    yard: string | undefined;
    timedYard: "bristol" | "tulsa" | undefined;
    finish?: (at: number) => void;
    settle?: ReturnType<CrawlTraffic["dispatch"]>;
  }
>();

let installed = false;

function isChallenge(headers: readonly (string | Uint8Array)[]) {
  for (let i = 0; i + 1 < headers.length; i += 2) {
    const name = headers[i];
    const value = headers[i + 1];
    if (name === undefined || value === undefined) continue;
    if (
      Buffer.from(name).toString().toLowerCase() === "cf-mitigated" &&
      Buffer.from(value).toString().toLowerCase() === "challenge"
    )
      return true;
  }
  return false;
}

export function observeCrawlHttp() {
  if (installed) return;
  installed = true;
  // A pooled socket may send from another async context. Associate the
  // request at creation, and count each actual send, including retries.
  subscribe("undici:request:create", (event) => {
    const traffic = crawlTraffic.getStore();
    if (!traffic) return;
    const message = RequestEvent.safeParse(event);
    if (!message.success) return;
    const origin = Origin.safeParse(message.data.request);
    if (!origin.success) return;
    const url = URL.parse(String(origin.data.origin));
    if (!url) return;
    const yard = crawlYardForOrigin(url.origin);
    let timedYard: "bristol" | "tulsa" | undefined;
    if (bristolRequestOrigin.getStore() === url.origin) timedYard = "bristol";
    else if (
      yard === "tulsa" &&
      url.origin === "https://chasencarsauto.com" &&
      process.env.TULSA_CRAWL_TIMING === "true"
    )
      timedYard = "tulsa";
    inFlight.set(message.data.request, {
      traffic,
      host: url.hostname,
      yard,
      timedYard,
    });
  });
  subscribe("undici:client:sendHeaders", (event) => {
    const message = RequestEvent.safeParse(event);
    if (!message.success) return;
    const sent = inFlight.get(message.data.request);
    if (!sent) return;
    if (sent.timedYard) {
      const attempt = sent.traffic.timedDispatch(
        sent.host,
        sent.timedYard,
        Date.now(),
      );
      sent.settle = attempt.settle;
      sent.finish = attempt.finish;
    } else
      sent.settle = sent.traffic.dispatch(
        sent.host,
        "http",
        Date.now(),
        sent.yard,
      );
  });
  const finish = (event: unknown) => {
    const message = RequestEvent.safeParse(event);
    if (!message.success) return;
    inFlight.get(message.data.request)?.finish?.(Date.now());
  };
  subscribe("undici:request:trailers", finish);
  subscribe("undici:request:error", finish);
  subscribe("undici:request:headers", (event) => {
    const message = RequestEvent.safeParse(event);
    if (!message.success) return;
    const sent = inFlight.get(message.data.request);
    if (!sent) return;
    const response = ResponseEvent.safeParse(event);
    if (!response.success) return;
    const { statusCode, headers } = response.data.response;
    if (statusCode < 200) return;
    sent.settle?.({
      kind: "response",
      status: statusCode,
      challenge: isChallenge(headers),
    });
  });
}
