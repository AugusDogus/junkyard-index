import { createHash } from "node:crypto";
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
const Row52Get = z.object({
  method: z.literal("GET"),
  path: z.string().startsWith("/odata/").max(8192),
});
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
    origin: string;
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

function observedRow52Target(origin: string, request: object) {
  if (
    origin !== "https://api.row52.com" ||
    process.env.ROW52_DISPATCH_TARGETS !== "true"
  )
    return undefined;
  const wire = Row52Get.safeParse(request);
  if (wire.success)
    return createHash("sha256")
      .update(origin + wire.data.path)
      .digest("hex");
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
      origin: url.origin,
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
    } else {
      const row52TargetSha256 = observedRow52Target(
        sent.origin,
        message.data.request,
      );
      sent.settle = sent.traffic.dispatch(
        sent.host,
        "http",
        Date.now(),
        sent.yard,
        row52TargetSha256,
      );
    }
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
