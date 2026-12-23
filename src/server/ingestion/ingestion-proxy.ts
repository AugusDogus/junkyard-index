/**
 * Strictly opt-in per-request HTTP proxy helper for ingestion crawlers.
 *
 * Bun's native `fetch(url, { proxy })` accepts a per-request proxy URL without
 * setting global `HTTPS_PROXY`/`HTTP_PROXY`. Only connectors that explicitly
 * opt in route requests through `INGESTION_PROXY_URL`, and any proxy URL or
 * embedded credentials are stripped from thrown errors before they can reach
 * logs, Sentry, or crawl evidence.
 */

export interface BunProxyRequestInit extends RequestInit {
  proxy?: string;
}

const URL_CREDENTIALS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;

function fromEnv(
  source: {
    readonly INGESTION_PROXY_URL?: string;
    readonly [key: string]: unknown;
  } = process.env,
): string | undefined {
  const value = source.INGESTION_PROXY_URL?.trim();
  return value && value.length > 0 ? value : undefined;
}

function redact(text: string, proxyUrl?: string): string {
  let out = text;
  const trimmed = proxyUrl?.trim();
  if (trimmed) {
    out = out.replaceAll(trimmed, "[REDACTED_PROXY]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        const userinfo = `${parsed.username}:${parsed.password}@`;
        out = out.replaceAll(userinfo, "***:***@");
        if (parsed.password.length >= 4) {
          out = out.replaceAll(parsed.password, "***");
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
  redact,
  redactError,
  requestInit,
} as const;
