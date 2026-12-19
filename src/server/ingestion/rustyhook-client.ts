import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { isRustyhookDonorUrl, rustyhookListingPage } from "./rustyhook-parser";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";

const RUSTYHOOK_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: false,
  limitMs: 60 * 60_000,
} as const;
const REFUSAL_DIAGNOSTIC_HEADERS = [
  "server",
  "cf-ray",
  "cf-mitigated",
  "content-type",
  "location",
  "x-sucuri-id",
  "x-sucuri-block",
] as const;
const REFUSAL_SNIPPET_MAX_BYTES = 1_024;
const REFUSAL_SNIPPET_MAX_CHARS = 180;
const REFUSAL_SNIPPET_TIMEOUT_MS = 2_000;

function sanitizeDiagnosticSnippet(raw: string): string {
  return raw
    .replace(
      /<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      " ",
    )
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, REFUSAL_SNIPPET_MAX_CHARS);
}

/** Collect compact header and body-prefix diagnostics for a refused response,
 * then cancel and unlock its stream so the connection is always released. */
async function readRustyhookRefusalDiagnostics(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const parts: string[] = [];
  for (const name of REFUSAL_DIAGNOSTIC_HEADERS) {
    const value = response.headers.get(name)?.trim();
    if (value) parts.push(`${name}=${value}`);
  }
  const body = response.body;
  if (body) {
    const reader = body.getReader();
    let done = false;
    let aborted = signal.aborted;
    const onAbort = () => {
      aborted = true;
      void reader.cancel().catch(() => undefined);
    };
    const timer = setTimeout(onAbort, REFUSAL_SNIPPET_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!aborted) {
        const chunks: Uint8Array[] = [];
        let length = 0;
        while (!aborted && length < REFUSAL_SNIPPET_MAX_BYTES) {
          const next = await reader.read();
          if (next.done) {
            done = true;
            break;
          }
          chunks.push(next.value);
          length += next.value.byteLength;
        }
        if (length > 0) {
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const snippet = sanitizeDiagnosticSnippet(
            new TextDecoder().decode(
              bytes.subarray(0, REFUSAL_SNIPPET_MAX_BYTES),
            ),
          );
          if (snippet.length > 0)
            parts.push(`snippet=${JSON.stringify(snippet)}`);
        }
      }
    } catch {
      // Never mask the original HTTP refusal when reading a diagnostic prefix fails.
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      try {
        if (!done) await reader.cancel();
      } catch {
        // Ignore cancel failures while releasing the refused response stream.
      } finally {
        reader.releaseLock();
      }
    }
  }
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

export class RustyhookProviderError extends Data.TaggedError(
  "RustyhookProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Rusty Hook Pittsburgh ${this.operation}: ${detail}. No advanced checkpoint is accepted; previous inventory is preserved. Inspect the native source and retain the last validated checkpoint.`;
  }
}
export function fetchRustyhookPage(
  url: string,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) {
  if (rustyhookListingPage(url) === null && !isRustyhookDonorUrl(url))
    return Effect.fail(
      new RustyhookProviderError({
        operation: "destination",
        cause: "URL is outside the bounded Pittsburgh donor catalog",
      }),
    );
  return gate(
    Effect.suspend(() => {
      return Effect.gen(function* () {
        return yield* fetchProviderBody({
          url,
          context: "Rusty Hook Pittsburgh " + url,
          headers: { Accept: "text/html" },
          redirect: "manual",
          retry: {
            timeoutMs: 25_000,
            retryLimit: 0,
            retryNetworkErrors: false,
          },
          read: async (response, signal) => {
            if (response.status === 403 && deferHttp403) {
              const diagnostics = await readRustyhookRefusalDiagnostics(
                response,
                signal,
              );
              throw new ProviderNotReadyDeferred({
                provider: "Rusty Hook Pittsburgh " + url,
                detail: `HTTP 403 mid-crawl refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
                cooldown: RUSTYHOOK_MID_CRAWL_403_COOLDOWN,
              });
            }
            if (
              response.status !== 200 ||
              response.redirected ||
              response.headers.has("content-range") ||
              (response.url && response.url !== url) ||
              response.headers
                .get("content-type")
                ?.split(";")[0]
                ?.trim()
                .toLowerCase() !== "text/html"
            ) {
              const diagnostics = await readRustyhookRefusalDiagnostics(
                response,
                signal,
              );
              throw new Error(
                `Expected complete, unredirected HTTP 200 HTML from ${url}, received ${response.status}${diagnostics}`,
              );
            }
            return readIPullUPullResponseText(
              response,
              "Rusty Hook Pittsburgh " + url,
              signal,
            );
          },
        });
      });
    }),
  ).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new RustyhookProviderError({ operation: url, cause }),
    ),
  );
}
