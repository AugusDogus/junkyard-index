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
  readonly allowedStatuses?: readonly number[];
  readonly binaryBody?: boolean;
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
 * Cap UTF-8 text response bodies returned over Durable Object RPC cleanly below
 * Cloudflare Durable Object's 32 MiB RPC frame limit.
 */
export const MAX_ENGINE_FETCH_RESPONSE_BYTES = 24 * 1024 * 1024;
/**
 * Cap binary response bodies transported as base64 at 20 MiB raw
 * (~26.7 MiB base64), safely below Cloudflare Durable Object's 32 MiB RPC limit.
 */
export const MAX_ENGINE_FETCH_BINARY_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_ALLOWED_TIMEOUT_MS = 120_000;
const CHARSET_RE = /;\s*charset\s*=\s*"?([^";\s]+)"?/iu;
const TEXT_MIME_RE =
  /^(?:text\/|application\/(?:json|x-json|xml|javascript|ecmascript|xhtml\+xml|x-www-form-urlencoded)|[^/\s]+\/[^/\s]+\+(?:json|xml)$)/iu;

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
  const [a, b, c] = octets;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // 127.0.0.0/8 loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    a >= 224 // multicast & reserved
  );
}

function parseIpv6Groups(rawIp: string): readonly number[] | null {
  const stripped = rawIp.toLowerCase().split("%")[0] ?? "";
  if (stripped.length === 0) return null;

  let working = stripped;
  let embeddedIpv4Groups: readonly [number, number] | null = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (ipv4 === null) return null;
    embeddedIpv4Groups = [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
    working = working.slice(0, lastColon);
    if (working === ":") working = "::";
  }

  const expectedHexGroups = embeddedIpv4Groups !== null ? 6 : 8;
  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseSide = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const tokens = part.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };

  let groups: number[];
  if (halves.length === 1) {
    const parsed = parseSide(halves[0] ?? "");
    if (parsed === null || parsed.length !== expectedHexGroups) return null;
    groups = parsed;
  } else {
    const left = parseSide(halves[0] ?? "");
    const right = parseSide(halves[1] ?? "");
    if (left === null || right === null) return null;
    const missing = expectedHexGroups - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  if (embeddedIpv4Groups !== null) {
    groups.push(embeddedIpv4Groups[0], embeddedIpv4Groups[1]);
  }
  return groups.length === 8 ? groups : null;
}

function isBlockedIpv6(rawIp: string): boolean {
  const groups = parseIpv6Groups(rawIp);
  if (groups === null) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g4 === undefined ||
    g5 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return true;
  }

  // ::/96 covers ::, ::1, and deprecated IPv4-compatible addresses like [::127.0.0.1] / [::7f00:1].
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 IPv4-mapped IPv6: enforce full IPv4 blocklist on the embedded address.
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    const mapped = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isBlockedIpv4(mapped);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix) and 64:ff9b:1::/48 (NAT64 local-use)
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return true;
  }

  // 2002::/16 (6to4 tunneling)
  if (g0 === 0x2002) return true;

  // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 deprecated site-local, ff00::/8 multicast
  if (
    (g0 & 0xfe00) === 0xfc00 ||
    (g0 & 0xffc0) === 0xfe80 ||
    (g0 & 0xffc0) === 0xfec0 ||
    (g0 & 0xff00) === 0xff00
  ) {
    return true;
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
  let allowedStatuses: readonly number[] | undefined;
  if (raw.allowedStatuses !== undefined) {
    if (!Array.isArray(raw.allowedStatuses)) return null;
    const parsedStatuses: number[] = [];
    for (const s of raw.allowedStatuses) {
      if (typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599) {
        return null;
      }
      parsedStatuses.push(s);
    }
    allowedStatuses = parsedStatuses;
  }
  if (raw.binaryBody !== undefined && typeof raw.binaryBody !== "boolean") {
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
    ...(allowedStatuses !== undefined ? { allowedStatuses } : {}),
    ...(raw.binaryBody !== undefined ? { binaryBody: raw.binaryBody } : {}),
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

function isBinaryContentType(contentType: string | null): boolean {
  const ct = contentType?.trim() ?? "";
  const media = (ct.split(";")[0] ?? "").trim().toLowerCase();
  return media.length > 0 && !TEXT_MIME_RE.test(media);
}

function encodeResponseBody(
  buffer: Buffer,
  contentType: string | null,
  forceBinary = false,
): { readonly body: string; readonly bodyEncoding?: "utf8" | "base64" } {
  if (buffer.byteLength === 0) return { body: "" };

  // Callers requesting raw binary bytes (for example application/pdf) always
  // receive lossless base64 regardless of whether the origin sent Content-Type.
  if (forceBinary || isBinaryContentType(contentType)) {
    return { body: buffer.toString("base64"), bodyEncoding: "base64" };
  }

  const ct = contentType?.trim() ?? "";
  const charset = CHARSET_RE.exec(ct)?.[1]?.trim().toLowerCase();

  // Explicit non-UTF-8 text charset (e.g. windows-1252 / iso-8859-1): decode into UTF-8 text.
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    try {
      const decoded = new TextDecoder(charset, { fatal: false }).decode(buffer);
      return { body: decoded, bodyEncoding: "utf8" };
    } catch {
      // Fall through to non-fatal UTF-8 decoding below.
    }
  }

  // Text/HTML/JSON/XML (or missing content-type): decode with non-fatal UTF-8
  // so a single bad byte becomes U+FFFD instead of falling back to base64 -> latin1
  // and garbling valid multi-byte UTF-8 characters on the page.
  return {
    body: new TextDecoder("utf-8", { fatal: false }).decode(buffer),
    bodyEncoding: "utf8",
  };
}

export async function executeEngineFetch(
  req: EngineFetchRequestPayload,
  options?: {
    readonly proxyUrl?: string | undefined;
    readonly fetchImpl?: (
      input: string | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    readonly refusalDelayMs?: number | undefined;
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

  const startedAt = Date.now();
  const refusalDelayMs =
    options?.refusalDelayMs ?? IngestionProxy.REFUSAL_RETRY_DELAY_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  let activeProxyUrl =
    resolvedProxyUrl !== undefined
      ? IngestionProxy.sessionAfterRefusals(resolvedProxyUrl)
      : undefined;
  let rotatedProxyUrl =
    activeProxyUrl !== resolvedProxyUrl ? activeProxyUrl : undefined;
  let retriedRefusal = false;

  const redactProxyText = (text: string): string => {
    const firstPass =
      rotatedProxyUrl !== undefined && rotatedProxyUrl !== resolvedProxyUrl
        ? IngestionProxy.redact(text, rotatedProxyUrl)
        : text;
    return IngestionProxy.redact(firstPass, resolvedProxyUrl);
  };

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
        activeProxyUrl !== undefined
          ? IngestionProxy.requestInit(baseInit, activeProxyUrl)
          : baseInit;

      let res: Response;
      try {
        res = await fetchImpl(url, init);
      } catch (firstCause) {
        if (
          activeProxyUrl !== undefined &&
          !controller.signal.aborted &&
          IngestionProxy.isTransientTunnelError(firstCause)
        ) {
          const nextProxy =
            IngestionProxy.rotateStickySession(activeProxyUrl) ??
            activeProxyUrl;
          activeProxyUrl = nextProxy;
          rotatedProxyUrl = nextProxy;
          res = await fetchImpl(
            url,
            IngestionProxy.requestInit(baseInit, nextProxy),
          );
        } else {
          throw firstCause;
        }
      }

      if (
        !retriedRefusal &&
        resolvedProxyUrl !== undefined &&
        activeProxyUrl !== undefined &&
        req.allowedStatuses?.includes(res.status) !== true &&
        IngestionProxy.isRetryableRefusal(method, res) &&
        // Room to wait and send again, else the refusal beats a timeout.
        req.timeoutMs - (Date.now() - startedAt) >
          refusalDelayMs + (Date.now() - startedAt)
      ) {
        const nextProxy = IngestionProxy.replaceRefusedSession(
          resolvedProxyUrl,
          activeProxyUrl,
        );
        if (nextProxy !== undefined) {
          retriedRefusal = true;
          await res.body?.cancel().catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, refusalDelayMs));
          activeProxyUrl = nextProxy;
          rotatedProxyUrl = nextProxy;
          res = await fetchImpl(
            url,
            IngestionProxy.requestInit(baseInit, nextProxy),
          );
        }
      }

      if (!REDIRECT_STATUSES.has(res.status)) {
        response = res;
        break;
      }

      const loc = res.headers.get("location");

      if (loc === null && req.allowedStatuses?.includes(res.status) === true) {
        response = res;
        break;
      }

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
    const contentType = response.headers.get("content-type");
    const forceBinary = req.binaryBody === true;
    const maxRpcBytes =
      forceBinary || isBinaryContentType(contentType)
        ? MAX_ENGINE_FETCH_BINARY_RESPONSE_BYTES
        : MAX_ENGINE_FETCH_RESPONSE_BYTES;
    const effectiveMaxBodyBytes = Math.min(req.maxBodyBytes, maxRpcBytes);
    const read = await readBodyBytesCapped(
      response,
      finalUrl,
      effectiveMaxBodyBytes,
      controller.signal,
    );
    const encoded = encodeResponseBody(read.buffer, contentType, forceBinary);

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
        detail: redactProxyText(cause.detail),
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
      detail: redactProxyText(rawDetail),
    };
  } finally {
    clearTimeout(timer);
  }
}
