import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { z } from "zod";

// Undici can send on a pooled socket outside the original fetch context.
// Bind the request object at creation and witness the actual send and trailers.
type Trace = {
  target: string;
  method: "GET" | "POST";
  sends: number;
  sentAt?: number;
  receivedAt?: number;
  finishedAt?: number;
  status?: number;
};
const current = new AsyncLocalStorage<Trace>();
const flights = new WeakMap<object, Trace>();
const message = z.object({ request: z.instanceof(Object) });
const description = z.object({
  origin: z.union([z.string(), z.instanceof(URL)]),
  path: z.string(),
  method: z.enum(["GET", "POST"]),
});
const headers = z.object({
  response: z.object({ statusCode: z.number().int() }),
});
let installed = false;

function install() {
  if (installed) return;
  installed = true;
  subscribe("undici:request:create", (event) => {
    const trace = current.getStore();
    if (!trace) return;
    const m = message.safeParse(event);
    if (!m.success) return;
    const d = description.safeParse(m.data.request);
    if (
      !d.success ||
      d.data.method !== trace.method ||
      URL.parse(d.data.path, String(d.data.origin))?.href !== trace.target
    ) {
      trace.sends = Infinity;
      return;
    }
    flights.set(m.data.request, trace);
  });
  const traceOf = (e: unknown) => {
    const m = message.safeParse(e);
    return m.success ? flights.get(m.data.request) : undefined;
  };
  subscribe("undici:client:sendHeaders", (e) => {
    const t = traceOf(e);
    if (t) {
      t.sends++;
      t.sentAt = Date.now();
    }
  });
  subscribe("undici:request:headers", (e) => {
    const t = traceOf(e);
    const h = t && headers.safeParse(e);
    if (t && h?.success && h.data.response.statusCode >= 200) {
      t.status = h.data.response.statusCode;
      t.receivedAt = Date.now();
    }
  });
  subscribe("undici:request:trailers", (e) => {
    const t = traceOf(e);
    if (t) t.finishedAt = Date.now();
  });
}

export function observeNativeSocket<T>(
  target: string,
  method: "GET" | "POST",
  send: () => Promise<T>,
) {
  install();
  const trace: Trace = { target, method, sends: 0 };
  return { trace, result: current.run(trace, send) };
}
