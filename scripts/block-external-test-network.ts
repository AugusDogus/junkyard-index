import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "0.0.0.0"]);

function isLocalHost(host: string | undefined | null): boolean {
  if (!host) return true;
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  return LOCAL_HOSTS.has(normalized) || normalized.endsWith(".localhost");
}

function blockedError(transport: string, target: string, host: string): Error {
  return new Error(
    `External network access blocked in tests: ${transport} ${target} (host "${host}" is not local). Mock the request or use a saved fixture instead of reaching a live host.`,
  );
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function parseHttpTarget(
  scheme: "http" | "https",
  first: unknown,
): { host: string; target: string } | null {
  if (typeof first === "string" || first instanceof URL) {
    const parsed = new URL(String(first));
    return { host: parsed.hostname, target: parsed.href };
  }
  if (typeof first === "object" && first !== null) {
    const options = first as {
      hostname?: string | null;
      host?: string | null;
      path?: string | null;
      socketPath?: string | null;
    };
    if (options.socketPath) return null;
    const rawHost = options.hostname ?? options.host ?? "";
    const host = rawHost.startsWith("[")
      ? rawHost.slice(0, rawHost.indexOf("]") + 1)
      : (rawHost.split(":")[0] ?? "");
    if (!host) return null;
    return { host, target: `${scheme}://${host}${options.path ?? ""}` };
  }
  return null;
}

function parseSocketTarget(
  first: unknown,
  second: unknown,
): { host: string; target: string } | null {
  // Bun/Node's net.connect normalizes arguments into [[options, cb]].
  const rawFirst = Array.isArray(first) ? first[0] : first;
  if (typeof rawFirst === "object" && rawFirst !== null) {
    const options = rawFirst as {
      host?: string;
      servername?: string;
      path?: string;
      port?: number;
    };
    if (options.path) return null;
    const host = options.host ?? options.servername;
    if (!host) return null;
    return { host, target: `${host}:${options.port ?? ""}` };
  }
  if (typeof rawFirst === "number" && typeof second === "string") {
    return { host: second, target: `${second}:${rawFirst}` };
  }
  return null;
}

function guardMethod<Fn extends (...args: never[]) => unknown>(
  original: Fn,
  defaultReceiver: unknown,
  guard: (args: readonly unknown[]) => void,
): Fn {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    guard(args);
    return Reflect.apply(original, this ?? defaultReceiver, args);
  };
  return wrapped as unknown as Fn;
}

if (process.env.ALLOW_EXTERNAL_TEST_NETWORK !== "1") {
  const realFetch = globalThis.fetch;
  const guardedFetch = Object.assign(function fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const raw = urlOf(input);
    if (/^https?:\/\//iu.test(raw)) {
      const parsed = new URL(raw);
      if (!isLocalHost(parsed.hostname)) {
        return Promise.reject(
          blockedError("fetch", parsed.href, parsed.hostname),
        );
      }
    }
    return realFetch(input, init);
  }, realFetch);
  globalThis.fetch = guardedFetch as typeof fetch;

  const guardSocket = (transport: string) => (args: readonly unknown[]) => {
    const target = parseSocketTarget(args[0], args[1]);
    if (target && !isLocalHost(target.host)) {
      throw blockedError(transport, target.target, target.host);
    }
  };

  const guardHttp =
    (scheme: "http" | "https", transport: string) =>
    (args: readonly unknown[]) => {
      const target = parseHttpTarget(scheme, args[0]);
      if (target && !isLocalHost(target.host)) {
        throw blockedError(transport, target.target, target.host);
      }
    };

  net.Socket.prototype.connect = guardMethod(
    net.Socket.prototype.connect,
    undefined,
    guardSocket("net.connect"),
  );
  net.connect = guardMethod(net.connect, net, guardSocket("net.connect"));
  net.createConnection = guardMethod(
    net.createConnection,
    net,
    guardSocket("net.connect"),
  );
  tls.connect = guardMethod(tls.connect, tls, guardSocket("tls.connect"));

  http.request = guardMethod(
    http.request,
    http,
    guardHttp("http", "http.request"),
  );
  http.get = guardMethod(http.get, http, guardHttp("http", "http.get"));
  https.request = guardMethod(
    https.request,
    https,
    guardHttp("https", "https.request"),
  );
  https.get = guardMethod(https.get, https, guardHttp("https", "https.get"));

  if (typeof globalThis.WebSocket === "function") {
    const RealWebSocket = globalThis.WebSocket;
    class GuardedWebSocket extends RealWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const parsed = new URL(String(url));
        if (!isLocalHost(parsed.hostname)) {
          throw blockedError("WebSocket", parsed.href, parsed.hostname);
        }
        super(url, protocols);
      }
    }
    globalThis.WebSocket = GuardedWebSocket as typeof WebSocket;
  }
}
