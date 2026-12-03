import { installCrawlOriginGuard } from "~/server/ingestion/crawl-origin-guard";
import type { FetchedPage } from "./provider-link-check";

/** What a buyer's desktop Chrome sends, so the page is the one they see. */
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const PLAIN_TIMEOUT_MS = 20_000;
/** Enough for any vehicle page's identifiers; larger bodies are cut. */
const MAX_BODY_BYTES = 2_000_000;

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (bytes < MAX_BODY_BYTES) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause =
    error.cause instanceof Error
      ? `: ${error.cause.message}`
      : typeof error.cause === "object" &&
          error.cause !== null &&
          "code" in error.cause
        ? `: ${String(error.cause.code)}`
        : "";
  return `${error.message}${cause}`;
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

/** One plain GET of a provider link, following redirects as a browser does,
 * as one request at a time (the caller paces hosts). Never throws. */
async function plain(
  url: string,
  request: typeof fetch = fetch,
): Promise<FetchedPage> {
  try {
    installCrawlOriginGuard();
    const response = await request(url, {
      redirect: "follow",
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(PLAIN_TIMEOUT_MS),
    });
    return {
      kind: "page",
      requestedUrl: url,
      finalUrl: response.url || url,
      status: response.status,
      contentType: response.headers.get("content-type"),
      challengeHeader: response.headers.get("cf-mitigated") === "challenge",
      body: await readCapped(response),
    };
  } catch (error) {
    return {
      kind: "error",
      requestedUrl: url,
      reason: isTimeout(error) ? "timeout" : "network",
      message: errorMessage(error),
    };
  }
}

export const ProviderLinkFetch = {
  BROWSER_HEADERS,
  plain,
  errorMessage,
  isTimeout,
} as const;
