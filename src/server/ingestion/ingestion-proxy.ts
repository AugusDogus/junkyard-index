import { BrowserProfiles } from "./browser-profiles";

/**
 * Strictly opt-in per-request HTTP proxy helper for ingestion crawlers.
 *
 * Bun's native `fetch(url, { proxy })` accepts a per-request proxy URL without
 * setting global `HTTPS_PROXY`/`HTTP_PROXY`. Only connectors that explicitly
 * opt in route requests through `INGESTION_PROXY_URL`, and any proxy URL or
 * embedded credentials (including Evomi sticky session tokens) are stripped
 * from thrown errors before they can reach logs, Sentry, or crawl evidence.
 */

export interface BunProxyRequestInit extends RequestInit {
  proxy?: string;
}

const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const SESSION_ID_RE = /^[a-zA-Z0-9]{4,32}$/;
const EXISTING_EVOMI_SESSION_RE = /_session-[a-zA-Z0-9]+/g;
const TRANSIENT_PROXY_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);
const TRANSIENT_PROXY_MESSAGE_RE =
  /ECONNRESET|EPROTO|ERR_SSL_WRONG_VERSION_NUMBER|wrong[_\s]version[_\s]number|TLS handshake|socket connection was closed|Proxy refused to open a tunnel/i;

function checkTransientTunnelError(cause: unknown, depth: number): boolean {
  if (depth > 4) return false;
  if (
    cause instanceof DOMException &&
    (cause.name === "AbortError" || cause.name === "TimeoutError")
  ) {
    return false;
  }
  if (cause instanceof Error) {
    if ("code" in cause && typeof cause.code === "string") {
      if (TRANSIENT_PROXY_ERROR_CODES.has(cause.code)) return true;
    }
    if (TRANSIENT_PROXY_MESSAGE_RE.test(cause.message)) return true;
    if (cause.cause !== undefined) {
      return checkTransientTunnelError(cause.cause, depth + 1);
    }
  }
  return false;
}

function isTransientTunnelError(cause: unknown): boolean {
  return checkTransientTunnelError(cause, 0);
}

function fromEnv(
  source: {
    readonly INGESTION_PROXY_URL?: string;
    readonly [key: string]: unknown;
  } = process.env,
): string | undefined {
  const value = source.INGESTION_PROXY_URL?.trim();
  return value && value.length > 0 ? value : undefined;
}

function isEvomiProxy(proxyUrl: string | undefined): boolean {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host.endsWith(".evomi.com") || host === "evomi.com";
  } catch {
    return false;
  }
}

/**
 * Returns a sticky-session variant of an Evomi proxy URL by appending
 * `_session-<sessionId>` to the proxy password (preserving existing suffixes
 * such as `_country-US` and replacing any prior `_session-*` token). Non-Evomi
 * URLs or calls without a valid session ID are returned unchanged.
 */
function withStickySession(
  proxyUrl: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return undefined;
  const cleanSession = sessionId?.trim();
  if (!cleanSession || !SESSION_ID_RE.test(cleanSession)) return trimmed;
  if (!isEvomiProxy(trimmed)) {
    return trimmed;
  }
  const parsed = new URL(trimmed);
  const basePassword = decodeURIComponent(parsed.password).replace(
    EXISTING_EVOMI_SESSION_RE,
    "",
  );
  parsed.password = `${basePassword}_session-${cleanSession}`;
  return parsed.toString();
}

function stickyFromEnv(
  source: {
    readonly INGESTION_PROXY_URL?: string;
    readonly [key: string]: unknown;
  } = process.env,
  sessionId: string | undefined = BrowserProfiles.currentSessionId(),
): string | undefined {
  return withStickySession(fromEnv(source), sessionId);
}

/** Replaces an Evomi proxy URL's sticky session with a fresh session ID so a
 * single retry after a transient tunnel or TLS handshake error lands on a new
 * residential exit peer. Non-Evomi proxies are returned unchanged. */
function rotateStickySession(
  proxyUrl: string | undefined,
  sessionId: string = BrowserProfiles.createSession().sessionId,
): string | undefined {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return undefined;
  return isEvomiProxy(trimmed)
    ? withStickySession(trimmed, sessionId)
    : trimmed;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hexCharPattern(ch: string): string {
  return /[a-fA-F]/u.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch;
}

function replaceMaybePercentEncoded(
  text: string,
  secret: string,
  replacement: string,
): string {
  if (secret.length < 4) return text;
  if (!/%[0-9a-fA-F]{2}/u.test(secret)) {
    return text.replaceAll(secret, replacement);
  }
  const pattern = escapeRegexLiteral(secret).replace(
    /%([0-9a-fA-F])([0-9a-fA-F])/gu,
    (_m, h1: string, h2: string) =>
      `%${hexCharPattern(h1)}${hexCharPattern(h2)}`,
  );
  return text.replace(new RegExp(pattern, "gu"), replacement);
}

function redact(text: string, proxyUrl?: string): string {
  let out = text;
  const trimmed = proxyUrl?.trim();
  if (trimmed) {
    out = replaceMaybePercentEncoded(out, trimmed, "[REDACTED_PROXY]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        const rawPassword = parsed.password;
        const rawBasePassword = rawPassword.replace(
          EXISTING_EVOMI_SESSION_RE,
          "",
        );
        const decodedPassword = decodeURIComponent(rawPassword);
        const basePassword = decodedPassword.replace(
          EXISTING_EVOMI_SESSION_RE,
          "",
        );
        const userinfo = `${parsed.username}:${parsed.password}@`;
        out = replaceMaybePercentEncoded(out, userinfo, "***:***@");
        out = replaceMaybePercentEncoded(out, rawPassword, "***");
        out = replaceMaybePercentEncoded(out, rawBasePassword, "***");
        if (decodedPassword.length >= 4) {
          out = out.replaceAll(decodedPassword, "***");
        }
        if (basePassword.length >= 4) {
          out = out.replaceAll(basePassword, "***");
        }
      }
    } catch {
      // Unparseable proxy URLs are already replaced literally above.
    }
  }
  return out.replace(URL_CREDENTIALS_RE, "$1***:***@");
}

function redactError(cause: unknown, proxyUrl?: string): unknown {
  if (typeof cause === "string") return redact(cause, proxyUrl);
  if (!(cause instanceof Error)) return cause;
  const redactedMessage = redact(cause.message, proxyUrl);
  const redactedCause =
    cause.cause !== undefined ? redactError(cause.cause, proxyUrl) : undefined;
  if (redactedMessage === cause.message && redactedCause === cause.cause) {
    return cause;
  }
  const sanitized = new Error(
    redactedMessage,
    redactedCause !== undefined ? { cause: redactedCause } : undefined,
  );
  sanitized.name = cause.name;
  return sanitized;
}

function requestInit(
  init: RequestInit,
  proxyUrl?: string,
): BunProxyRequestInit {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return init;
  return { ...init, proxy: trimmed };
}

export const IngestionProxy = {
  fromEnv,
  isEvomiProxy,
  withStickySession,
  rotateStickySession,
  stickyFromEnv,
  isTransientTunnelError,
  redact,
  redactError,
  requestInit,
} as const;
