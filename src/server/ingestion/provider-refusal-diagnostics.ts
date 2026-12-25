const NON_200_DIAGNOSTIC_HEADERS = [
  "server",
  "cf-ray",
  "cf-mitigated",
  "cache-provider",
  "wpo-cache-status",
  "x-urg-storage",
  "x-amzn-errortype",
  "x-amzn-requestid",
] as const;
const NON_200_SNIPPET_MAX_BYTES = 1_024;
const NON_200_SNIPPET_MAX_CHARS = 180;
const NON_200_SNIPPET_TIMEOUT_MS = 2_000;

function sanitizeDiagnosticSnippet(raw: string): string {
  return raw
    .replace(
      /<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      " ",
    )
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NON_200_SNIPPET_MAX_CHARS);
}

/** Collect compact header and (for 4xx/5xx refusals) bounded body-prefix
 * diagnostics for a refused response, then cancel and unlock its stream so
 * the underlying connection is always released. */
export async function readProviderRefusalDiagnostics(
  response: Pick<Response, "status" | "headers" | "body">,
  signal: AbortSignal,
): Promise<{ diagnostics: string; cancelError: unknown }> {
  const parts: string[] = [];
  for (const name of NON_200_DIAGNOSTIC_HEADERS) {
    const value = response.headers.get(name)?.trim();
    if (value) parts.push(`${name}=${value}`);
  }
  const body = response.body;
  let cancelError: unknown = null;
  if (body) {
    if (response.status < 400) {
      try {
        await body.cancel();
      } catch (cause) {
        cancelError = cause;
      }
    } else {
      const reader = body.getReader();
      let done = false;
      let aborted = signal.aborted;
      let cancelPromise: Promise<void> | null = null;
      const startCancel = () => {
        if (cancelPromise === null) cancelPromise = reader.cancel();
        return cancelPromise;
      };
      const onAbort = () => {
        aborted = true;
        void startCancel().catch(() => undefined);
      };
      const timer = setTimeout(onAbort, NON_200_SNIPPET_TIMEOUT_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (!aborted) {
          const chunks: Uint8Array[] = [];
          let length = 0;
          while (!aborted && length < NON_200_SNIPPET_MAX_BYTES) {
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
                bytes.subarray(0, NON_200_SNIPPET_MAX_BYTES),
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
          if (cancelPromise !== null) await cancelPromise;
          else if (!done) await startCancel();
        } catch (cause) {
          cancelError = cause;
        } finally {
          reader.releaseLock();
        }
      }
    }
  }
  return {
    diagnostics: parts.length > 0 ? ` (${parts.join(", ")})` : "",
    cancelError,
  };
}
