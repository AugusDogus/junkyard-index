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

function fromEnv(
  source: {
    readonly INGESTION_PROXY_URL?: string;
    readonly [key: string]: unknown;
  } = process.env,
): string | undefined {
  const value = source.INGESTION_PROXY_URL?.trim();
  return value && value.length > 0 ? value : undefined;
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
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".evomi.com") && host !== "evomi.com") {
    return trimmed;
  }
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

function redact(text: string, proxyUrl?: string): string {
  let out = text;
  const trimmed = proxyUrl?.trim();
  if (trimmed) {
    out = out.replaceAll(trimmed, "[REDACTED_PROXY]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        const decodedPassword = decodeURIComponent(parsed.password);
        const basePassword = decodedPassword.replace(
          EXISTING_EVOMI_SESSION_RE,
          "",
        );
        const userinfo = `${parsed.username}:${parsed.password}@`;
        out = out.replaceAll(userinfo, "***:***@");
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
  withStickySession,
  stickyFromEnv,
  redact,
  redactError,
  requestInit,
} as const;
