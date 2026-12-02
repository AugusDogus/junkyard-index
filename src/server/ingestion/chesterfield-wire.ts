import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { z } from "zod";
import type { ChesterfieldYardName } from "./chesterfield-donor";

export const wireHash = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export type PhotoDonor = {
  yard: ChesterfieldYardName;
  stock: string;
  catalogAttemptId: string;
  catalogSha256: string;
  originalTargetSha256: string;
};
export type WireRole =
  | { kind: "catalog"; key: string; requestBodySha256: string }
  | {
      kind: "photo";
      key: string;
      donor: PhotoDonor;
      redirectFrom: string | null;
    }
  | { kind: "store" };
export type WireAttempt = {
  id: string;
  host: string;
  method: string;
  urlSha256: string;
  path: string;
  sentAtMs: number;
  receivedAt: number | null;
  finishedAtMs: number | null;
  status: number | null;
  locationSha256: string | null;
  challenge: boolean;
  retryAfter: string | null;
  bodySha256: string | null;
  role: WireRole | null;
};
export type NativeRead = {
  role: Exclude<WireRole, { kind: "store" }>;
  url: string;
  sends: WireAttempt[];
};
type Flight = NativeRead | { role: { kind: "store" } };
const flight = new AsyncLocalStorage<Flight>();
export const wireDay = new AsyncLocalStorage<{
  attempts: WireAttempt[];
  overflow: boolean;
}>();
export function observeRequest<T>(read: Flight, work: () => T) {
  return flight.run(read, work);
}

const eventRequest = z.object({ request: z.instanceof(Object) });
const description = z.object({
  origin: z.union([z.string(), z.instanceof(URL)]),
  path: z.string(),
  method: z.string(),
});
const reply = z.object({
  response: z.object({
    statusCode: z.number(),
    headers: z.array(z.union([z.string(), z.instanceof(Uint8Array)])),
  }),
});
function header(headers: readonly (string | Uint8Array)[], name: string) {
  for (let i = 0; i + 1 < headers.length; i += 2) {
    const key = headers[i],
      value = headers[i + 1];
    if (
      key !== undefined &&
      value !== undefined &&
      Buffer.from(key).toString("latin1").toLowerCase() === name
    )
      return Buffer.from(value).toString("latin1");
  }
  return null;
}
let installed = false;
export function installChesterfieldWireObserver() {
  if (installed) return;
  installed = true;
  const requests = new WeakMap<
    object,
    {
      scope: NonNullable<ReturnType<typeof wireDay.getStore>>;
      target: URL;
      method: string;
      flight?: Flight;
      last?: WireAttempt;
    }
  >();
  subscribe("undici:request:create", (event) => {
    const scope = wireDay.getStore();
    if (!scope) return;
    const msg = eventRequest.safeParse(event);
    if (!msg.success) {
      scope.overflow = true;
      return;
    }
    const parsed = description.safeParse(msg.data.request);
    if (!parsed.success) {
      scope.overflow = true;
      return;
    }
    const target = URL.parse(parsed.data.path, String(parsed.data.origin));
    if (!target) {
      scope.overflow = true;
      return;
    }
    requests.set(msg.data.request, {
      scope,
      target,
      method: parsed.data.method,
      flight: flight.getStore(),
    });
  });
  function request(event: unknown) {
    const msg = eventRequest.safeParse(event);
    return msg.success ? requests.get(msg.data.request) : undefined;
  }
  subscribe("undici:client:sendHeaders", (event) => {
    const item = request(event);
    if (!item) return;
    if (item.scope.attempts.length >= 512) {
      item.scope.overflow = true;
      return;
    }
    const { target, method } = item;
    const f = item.flight;
    const role = f && (!("url" in f) || f.url === target.href) ? f.role : null;
    const attempt: WireAttempt = {
      id: randomUUID(),
      host: target.hostname,
      method,
      urlSha256: wireHash(target.href),
      path:
        target.hostname === "chesterfieldauto.com" &&
        ["/search-our-inventory-by-location", "/newest-cars"].includes(
          target.pathname,
        )
          ? target.pathname
          : "other",
      sentAtMs: Date.now(),
      receivedAt: null,
      finishedAtMs: null,
      status: null,
      locationSha256: null,
      challenge: false,
      retryAfter: null,
      bodySha256: null,
      role,
    };
    item.scope.attempts.push(attempt);
    if (f && "sends" in f && role) f.sends.push(attempt);
    item.last = attempt;
  });
  subscribe("undici:request:headers", (event) => {
    const item = request(event);
    if (!item?.last) return;
    const msg = reply.safeParse(event);
    if (!msg.success || msg.data.response.statusCode < 200) return;
    const { headers, statusCode } = msg.data.response;
    item.last.receivedAt = Date.now();
    item.last.status = statusCode;
    item.last.challenge =
      header(headers, "cf-mitigated")?.toLowerCase() === "challenge";
    const retryAfter = header(headers, "retry-after");
    item.last.retryAfter =
      retryAfter === null
        ? null
        : /^(?:[0-9]{1,10}|[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9:]{8} GMT)$/.test(
              retryAfter,
            )
          ? retryAfter
          : "invalid";
    const location = header(headers, "location");
    const resolved = location && URL.parse(location, item.target);
    item.last.locationSha256 = resolved ? wireHash(resolved.href) : null;
  });
  function finish(event: unknown) {
    const item = request(event);
    if (item?.last && item.last.finishedAtMs === null)
      item.last.finishedAtMs = Date.now();
  }
  subscribe("undici:request:trailers", finish);
  subscribe("undici:request:error", finish);
}
