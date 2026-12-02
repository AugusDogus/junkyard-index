import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { z } from "zod";
import { fetchCrawlDocument } from "./crawl-traffic";
import { pullapartAttemptFor } from "./pullapart-permit";

const hosts = new Set([
  "externalinterchangeservice.pullapart.com",
  "api.zippopotam.us",
  "inventoryservice.pullapart.com",
  "imageservice.pullapart.com",
]);
const sha = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

type Route = {
  method: "GET" | "POST";
  bodySha256: string;
  bodyEvidence: "wire" | "dispatch-input";
  yard: string | null;
};
type Send = {
  host: string;
  targetSha256: string;
  route: Route | null;
  sentAt: number;
  status: number | null;
  finishedAt: number | null;
  failed: boolean;
};
export type PullapartWireCensus = { sends: Send[]; overflow: number };
const active = new AsyncLocalStorage<PullapartWireCensus>();
const message = z.object({ request: z.instanceof(Object) });
const target = z.object({
  method: z.string(),
  origin: z.union([z.string(), z.instanceof(URL)]),
  path: z.string(),
});
const searchYard = z.object({
  Locations: z.tuple([z.number().int().positive()]),
});

function routeFor(
  url: URL,
  method: string,
  body: Buffer | null,
  bodyEvidence: Route["bodyEvidence"],
): Route | null {
  if (!body) return null;
  try {
    const text = body.toString("utf8");
    if (!body.equals(Buffer.from(text))) return null;
    let yard =
      url.searchParams.get("locations") ??
      url.searchParams.get("locID") ??
      /^\/VehicleExtendedInfo\/(\d+)\//.exec(url.pathname)?.[1];
    if (method === "POST")
      yard = String(searchYard.parse(JSON.parse(text)).Locations[0]);
    const { wire } = pullapartAttemptFor(
      url.href,
      { method, ...(body.length ? { body: text } : {}) },
      yard ?? undefined,
    );
    return {
      method: wire.method,
      bodyEvidence,
      bodySha256: sha(body),
      yard: yard ?? null,
    };
  } catch {
    return null;
  }
}

const input = new AsyncLocalStorage<{
  url: string;
  method: string;
  body: string;
}>();

export function observedPullapartFetch() {
  if (!active.getStore()) return undefined;
  return (url: string, init: RequestInit, yard?: string) => {
    const method = init.method ?? "GET";
    if (typeof init.body !== "string" || Buffer.byteLength(init.body) > 512)
      return fetchCrawlDocument(url, init, yard);
    return input.run({ url, method, body: init.body }, () =>
      fetchCrawlDocument(url, init, yard),
    );
  };
}

type Pending = {
  census: PullapartWireCensus;
  url: URL;
  method: string;
  send?: Send;
  dispatchBody?: string;
  body: Buffer | null;
};
const pending = new WeakMap<object, Pending>();
let installed = false;

function install() {
  if (installed) return;
  installed = true;
  subscribe("undici:request:create", (event) => {
    const census = active.getStore();
    if (!census) return;
    const entry = message.safeParse(event);
    if (!entry.success) return;
    const parsed = target.safeParse(entry.data.request);
    if (!parsed.success) return;
    const { origin, path, method } = parsed.data;
    const url = URL.parse(String(origin) + path);
    if (!url || !hosts.has(url.hostname)) return;
    const original = input.getStore();
    const dispatchBody =
      original?.url === url.href && original.method === method
        ? original.body
        : undefined;
    pending.set(entry.data.request, {
      census,
      url,
      method,
      dispatchBody,
      body: Buffer.alloc(0),
    });
  });
  function onRequest(name: string, use: (p: Pending, event: unknown) => void) {
    subscribe(name, (event) => {
      const entry = message.safeParse(event);
      if (!entry.success) return;
      const p = pending.get(entry.data.request);
      if (p) use(p, event);
    });
  }
  onRequest("undici:client:sendHeaders", (p) => {
    if (p.census.sends.length >= 2048) {
      p.census.overflow++;
      delete p.send;
      return;
    }
    p.body = Buffer.alloc(0);
    p.send = {
      host: p.url.hostname,
      targetSha256: sha(p.url.href),
      route: null,
      sentAt: Date.now(),
      status: null,
      finishedAt: null,
      failed: false,
    };
    p.census.sends.push(p.send);
  });
  const chunk = z.object({
    chunk: z.union([z.instanceof(Uint8Array), z.string()]),
  });
  onRequest("undici:request:bodyChunkSent", (p, event) => {
    if (!p.send || !p.body) return;
    const data = chunk.safeParse(event);
    if (
      !data.success ||
      Buffer.byteLength(data.data.chunk) + p.body.length > 512
    ) {
      p.body = null;
      return;
    }
    p.body = Buffer.concat([p.body, Buffer.from(data.data.chunk)]);
  });
  onRequest("undici:request:bodySent", (p) => {
    if (p.send) {
      // Undici 6 reports completed uploads but does not emit bodyChunkSent.
      // Bind its original immutable fetch string only to that exact physical URL and method.
      const supplied =
        p.body?.length === 0 &&
        p.method === "POST" &&
        p.dispatchBody !== undefined;
      p.send.route =
        supplied && p.dispatchBody !== undefined
          ? routeFor(
              p.url,
              p.method,
              Buffer.from(p.dispatchBody),
              "dispatch-input",
            )
          : routeFor(p.url, p.method, p.body, "wire");
    }
    p.body = null;
  });
  const response = z.object({
    response: z.object({ statusCode: z.number().int().gte(200).lte(599) }),
  });
  onRequest("undici:request:headers", (p, event) => {
    const data = response.safeParse(event);
    if (p.send && data.success) p.send.status = data.data.response.statusCode;
  });
  onRequest("undici:request:trailers", (p) => {
    if (p.send) p.send.finishedAt = Date.now();
  });
  onRequest("undici:request:error", (p) => {
    if (p.send) {
      p.send.failed = true;
      p.send.finishedAt = Date.now();
    }
  });
}

export async function observePullapartStep<T>(
  work: () => Promise<T>,
  persist: (census: PullapartWireCensus) => Promise<void>,
) {
  install();
  const census: PullapartWireCensus = { sends: [], overflow: 0 };
  try {
    return await active.run(census, work);
  } finally {
    try {
      await persist(census);
    } catch {
      // Retrying the source step here could dispatch the same yard request again.
      console.error(
        "Pull-A-Part census upload failed. Exclude this step from the daily request baseline.",
      );
    }
  }
}
