import { IngestionProxy } from "../../src/server/ingestion/ingestion-proxy";

export interface EngineFetchRequestPayload {
  readonly transport: "http" | "proxy";
  readonly url: string;
  readonly method: "GET" | "POST" | "HEAD";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly followRedirects?: boolean;
  readonly allowCrossHostRedirect?: boolean;
  readonly sessionId?: string;
}

export type EngineFetchResponsePayload =
  | {
      readonly ok: true;
      readonly status: number;
      readonly finalUrl: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly setCookies: readonly string[];
      readonly body: string;
      readonly bodyEncoding?: "utf8" | "base64";
      readonly bytes: number;
      readonly truncated?: boolean;
    }
  | {
      readonly ok: false;
      readonly failureKind: "http" | "timeout" | "truncated" | "network";
      readonly status?: number;
      readonly url: string;
      readonly detail: string;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
]);
const MAX_ACCEPTED_BODY_BYTES = 55 * 1024 * 1024;
/**
 * Cap the response body returned over Durable Object RPC cleanly below
 * Cloudflare Durable Object's 32 MiB RPC frame limit (leaving room for JSON
 * and base64 encoding overhead).
 */
export const MAX_ENGINE_FETCH_RESPONSE_BYTES = 24 * 1024 * 1024;
const MAX_ALLOWED_TIMEOUT_MS = 120_000;
const CHARSET_RE = /;\s*charset\s*=\s*"?([^";\s]+)"?/iu;
const TEXT_MIME_RE =
  /^(?:text\/|application\/(?:json|xml|javascript|ecmascript|xhtml\+xml|x-www-form-urlencoded)|[^/]+\+(?:json|xml))/iu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMethod(value: unknown): "GET" | "POST" | "HEAD" | null {
  if (value === "GET" || value === "POST" || value === "HEAD") return value;
  return null;
}

function parseIpv4Octets(
  ip: string,
): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  const [a, b, c, d] = octets;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined
  ) {
    return null;
  }
  return [a, b, c, d];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (octets === null) return false;
  const [a, b] = octets;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // 127.0.0.0/8 loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    a >= 224 // multicast & reserved
  );
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (
    ip === "::" ||
    ip === "::1" ||
    ip === "0:0:0:0:0:0:0:1" ||
    ip === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith("::ffff:")) {
    const suffix = ip.slice("::ffff:".length);
    if (isBlockedIpv4(suffix)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(suffix);
    if (hexMatch?.[1] && hexMatch[2]) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIpv4(mapped)) return true;
    }
  }
  const firstGroup = ip.split(":")[0] ?? "";
  if (/^[0-9a-f]{1,4}$/u.test(firstGroup)) {
    const first = parseInt(firstGroup, 16);
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast
    if (
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Defense-in-depth SSRF guard blocking loopback, RFC1918 private, link-local,
 * cloud metadata, and local-domain targets on both initial and redirect URLs.
 */
export function isBlockedEngineFetchUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");
  if (host.length === 0) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  if (parseIpv4Octets(host) !== null) return isBlockedIpv4(host);
  if (host.includes(":")) return isBlockedIpv6(host);
  return false;
}

export function parseEngineFetchRequest(
  raw: unknown,
): EngineFetchRequestPayload | null {
  if (!isPlainRecord(raw)) return null;

  const transport = raw.transport;
  if (transport !== "http" && transport !== "proxy") return null;

  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw.url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return null;
  }

  const method = parseMethod(raw.method);
  if (method === null) return null;

  if (!isPlainRecord(raw.headers)) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.headers)) {
    if (typeof v !== "string") return null;
    headers[k] = v;
  }

  if (raw.body !== undefined && typeof raw.body !== "string") return null;
  if (
    typeof raw.timeoutMs !== "number" ||
    !Number.isFinite(raw.timeoutMs) ||
    raw.timeoutMs <= 0
  ) {
    return null;
  }
  const clampedTimeoutMs = Math.max(
    1,
    Math.min(Math.floor(raw.timeoutMs), MAX_ALLOWED_TIMEOUT_MS),
  );

  if (
    typeof raw.maxBodyBytes !== "number" ||
    !Number.isFinite(raw.maxBodyBytes) ||
    raw.maxBodyBytes < 1 ||
    raw.maxBodyBytes > MAX_ACCEPTED_BODY_BYTES
  ) {
    return null;
  }
  if (
    raw.followRedirects !== undefined &&
    typeof raw.followRedirects !== "boolean"
  ) {
    return null;
  }
  if (
    raw.allowCrossHostRedirect !== undefined &&
    typeof raw.allowCrossHostRedirect !== "boolean"
  ) {
    return null;
  }
  if (raw.sessionId !== undefined && typeof raw.sessionId !== "string") {
    return null;
  }

  return {
    transport,
    url: raw.url,
    method,
    headers,
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    timeoutMs: clampedTimeoutMs,
    maxBodyBytes: Math.floor(raw.maxBodyBytes),
    ...(raw.followRedirects !== undefined
      ? { followRedirects: raw.followRedirects }
      : {}),
    ...(raw.allowCrossHostRedirect !== undefined
      ? { allowCrossHostRedirect: raw.allowCrossHostRedirect }
      : {}),
    ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
  };
}

class FetchStepFailure extends Error {
  constructor(
    readonly failureKind: "http" | "timeout" | "truncated" | "network",
    readonly url: string,
    readonly detail: string,
    readonly status?: number,
  ) {
    super(detail);
  }
}

const splitSetCookies = (raw: string | null): readonly string[] =>
  raw !== null ? raw.split(/,(?=\s*[^;=,\s]+=)/u) : [];

const parseHost = (url: string): string | null => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
};

async function readBodyBytesCapped(
  response: Response,
  finalUrl: string,
  maxBodyBytes: number,
  signal: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly bytes: number }> {
  if (response.body === null) return { buffer: Buffer.alloc(0), bytes: 0 };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;

  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new FetchStepFailure("timeout", finalUrl, "Body timed out."));
      void reader.cancel();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel();
        throw new FetchStepFailure(
          "truncated",
          finalUrl,
          `Body exceeded ${maxBodyBytes} B (${total} B).`,
        );
      }
      chunks.push(step.value);
    }

    return { buffer: Buffer.concat(chunks), bytes: total };
  } finally {
    if (onAbort !== null) signal.removeEventListener("abort", onAbort);
  }
}

function encodeResponseBody(
  buffer: Buffer,
  contentType: string | null,
): { readonly body: string; readonly bodyEncoding?: "utf8" | "base64" } {
  if (buffer.byteLength === 0) return { body: "" };

  const ct = contentType?.trim() ?? "";
  const media = (ct.split(";")[0] ?? "").trim().toLowerCase();
  const charset = CHARSET_RE.exec(ct)?.[1]?.trim().toLowerCase();

  // Explicit non-UTF-8 text charset (e.g. windows-1252 / iso-8859-1): decode into UTF-8 text.
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    try {
      const decoded = new TextDecoder(charset, { fatal: false }).decode(buffer);
      return { body: decoded, bodyEncoding: "utf8" };
    } catch {
      // Fall through to binary-safe handling for unsupported charsets.
    }
  }

  // Binary content types (e.g. image/*, pdf, octet-stream): transport losslessly in base64.
  if (media.length > 0 && !TEXT_MIME_RE.test(media)) {
    return { body: buffer.toString("base64"), bodyEncoding: "base64" };
  }

  // Verify valid UTF-8 for text/unspecified responses; preserve invalid UTF-8 bytes via base64.
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return { body: text, bodyEncoding: "utf8" };
  } catch {
    return { body: buffer.toString("base64"), bodyEncoding: "base64" };
  }
}

export async function executeEngineFetch(
  req: EngineFetchRequestPayload,
  options?: {
    readonly proxyUrl?: string | undefined;
    readonly fetchImpl?: (
      input: string | URL,
      init?: RequestInit,
    ) => Promise<Response>;
  },
): Promise<EngineFetchResponsePayload> {
  if (isBlockedEngineFetchUrl(req.url)) {
    return {
      ok: false,
      failureKind: "network",
      url: req.url,
      detail: `Blocked non-public engine fetch target: ${req.url}`,
    };
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const resolvedProxyUrl =
    req.transport === "proxy"
      ? IngestionProxy.withStickySession(
          options?.proxyUrl ?? IngestionProxy.fromEnv(),
          req.sessionId,
        )
      : undefined;

  if (req.transport === "proxy" && !resolvedProxyUrl) {
    return {
      ok: false,
      failureKind: "network",
      url: req.url,
      detail: "INGESTION_PROXY_URL is not configured for proxy transport.",
    };
  }

  const effectiveMaxBodyBytes = Math.min(
    req.maxBodyBytes,
    MAX_ENGINE_FETCH_RESPONSE_BYTES,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);

  try {
    let url = req.url;
    let method = req.method;
    let body = req.body;
    let headers: Record<string, string> = { ...req.headers };
    const initialHost = parseHost(url);
    let response: Response | null = null;

    for (let hop = 0; hop <= 5; hop += 1) {
      const baseInit: RequestInit = {
        method,
        headers,
        signal: controller.signal,
        redirect: "manual",
        ...(body !== undefined ? { body } : {}),
      };
      const init =
        resolvedProxyUrl !== undefined
          ? IngestionProxy.requestInit(baseInit, resolvedProxyUrl)
          : baseInit;

      let res: Response;
      try {
        res = await fetchImpl(url, init);
      } catch (firstCause) {
        if (
          resolvedProxyUrl !== undefined &&
          !controller.signal.aborted &&
          IngestionProxy.isTransientTunnelError(firstCause)
        ) {
          res = await fetchImpl(url, init);
        } else {
          throw firstCause;
        }
      }

      if (!REDIRECT_STATUSES.has(res.status)) {
        response = res;
        break;
      }

      const loc = res.headers.get("location");

      if (req.followRedirects === false) {
        await res.body?.cancel().catch(() => undefined);
        const target = loc !== null ? (URL.parse(loc, url)?.href ?? loc) : url;
        throw new FetchStepFailure(
          "http",
          target,
          `Blocked HTTP ${res.status} redirect from ${url}${loc !== null ? ` to ${target}` : ""}.`,
          res.status,
        );
      }

      if (loc === null || hop === 5) {
        throw new FetchStepFailure(
          "http",
          loc ?? url,
          `Redirect error from ${url}.`,
          res.status,
        );
      }

      const nextUrl = new URL(loc, url).href;

      if (isBlockedEngineFetchUrl(nextUrl)) {
        await res.body?.cancel().catch(() => undefined);
        throw new FetchStepFailure(
          "http",
          nextUrl,
          `Blocked redirect to non-public target ${nextUrl}.`,
          res.status,
        );
      }

      if (parseHost(nextUrl) !== initialHost) {
        if (req.allowCrossHostRedirect !== true) {
          throw new FetchStepFailure(
            "http",
            nextUrl,
            `Blocked cross-host redirect to ${nextUrl}.`,
            res.status,
          );
        }

        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([k]) => !SENSITIVE_HEADERS.has(k.toLowerCase()),
          ),
        );
      }

      if (res.status === 303) {
        method = "GET";
        body = undefined;
      }

      url = nextUrl;
    }

    if (response === null) {
      throw new FetchStepFailure("network", req.url, "No HTTP response.");
    }

    const setCookies =
      "getSetCookie" in response.headers &&
      response.headers.getSetCookie().length > 0
        ? response.headers.getSetCookie()
        : splitSetCookies(response.headers.get("set-cookie"));

    const finalUrl = response.url.length > 0 ? response.url : url;
    const headersOut = Object.fromEntries(
      [...response.headers.entries()].map(([k, v]) => [k.toLowerCase(), v]),
    );
    const read = await readBodyBytesCapped(
      response,
      finalUrl,
      effectiveMaxBodyBytes,
      controller.signal,
    );
    const encoded = encodeResponseBody(
      read.buffer,
      response.headers.get("content-type"),
    );

    return {
      ok: true,
      status: response.status,
      finalUrl,
      headers: headersOut,
      setCookies,
      body: encoded.body,
      ...(encoded.bodyEncoding !== undefined
        ? { bodyEncoding: encoded.bodyEncoding }
        : {}),
      bytes: read.bytes,
    };
  } catch (cause) {
    if (cause instanceof FetchStepFailure) {
      return {
        ok: false,
        failureKind: cause.failureKind,
        ...(cause.status !== undefined ? { status: cause.status } : {}),
        url: cause.url,
        detail: IngestionProxy.redact(cause.detail, resolvedProxyUrl),
      };
    }

    if (controller.signal.aborted) {
      return {
        ok: false,
        failureKind: "timeout",
        url: req.url,
        detail: `Timed out after ${req.timeoutMs} ms.`,
      };
    }

    const rawDetail = cause instanceof Error ? cause.message : String(cause);
    return {
      ok: false,
      failureKind: "network",
      url: req.url,
      detail: IngestionProxy.redact(rawDetail, resolvedProxyUrl),
    };
  } finally {
    clearTimeout(timer);
  }
}
