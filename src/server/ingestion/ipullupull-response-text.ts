import { transientRejection } from "./ingestion-validation";
import { BodyCheck } from "./provider-body";
import { ProviderFailure } from "./provider-failure";

export const IPULLUPULL_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Bounded, complete UTF-8 bodies for the CSV export and HTML media pages.
 * HTTP status and MIME remain each caller's responsibility; `check` sets the
 * body grammar (see `readBoundedResponseText`). Callers may lower the
 * streaming byte limit without increasing the shared cap.
 */
export async function readIPullUPullResponseText(
  response: BoundedResponse,
  context: string,
  signal: AbortSignal,
  maximumBytes = IPULLUPULL_MAX_RESPONSE_BYTES,
  check: BodyCheck = BodyCheck.logOnly,
  onVerifiedBytes?: (body: Uint8Array, text: string) => void,
): Promise<string> {
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    maximumBytes > IPULLUPULL_MAX_RESPONSE_BYTES
  )
    throw new Error(
      `${context} response byte limit must be an integer between 1 and ${IPULLUPULL_MAX_RESPONSE_BYTES}; use the default or a smaller source limit.`,
    );
  return readBoundedResponseText(
    response,
    context,
    signal,
    maximumBytes,
    "utf-8-fatal",
    check,
    onVerifiedBytes,
  );
}

/** `utf-8-fatal` rejects malformed bytes. `utf-8-replace` substitutes U+FFFD,
 * only for a source whose declared UTF-8 pages carry stray single-byte text. */
export type ResponseTextDecoding = "utf-8-fatal" | "utf-8-replace";

export function decodeResponseText(
  bytes: Uint8Array,
  decoding: ResponseTextDecoding,
): string {
  return new TextDecoder("utf-8", {
    fatal: decoding === "utf-8-fatal",
  }).decode(bytes);
}

/** A fetch or document-transport response; `url` names it in log-only
 * warnings. */
export type BoundedResponse = Pick<Response, "body" | "headers"> & {
  readonly url?: string;
};

/**
 * Complete UTF-8 reader with an explicit provider-owned streaming bound.
 * Failures are `ProviderFailure`s, checked in this order:
 *
 * 1. More than `maximumBytes`: oversize, before any grammar. Under an
 *    enforced `check` it ends the attempt without step retries (a transient
 *    rejection); otherwise the step retries it, as before.
 * 2. Content-Length differs from an unencoded body: truncated.
 * 3. Not UTF-8 under `utf-8-fatal`: malformed-encoding.
 * 4. `check`'s grammar (`BodyCheck.verify`). This is the only truncation check
 *    for a compressed body, whose Content-Length is its wire size.
 *
 * Truncated and malformed bodies are ordinary failures the step retries.
 */
export async function readBoundedResponseText(
  response: BoundedResponse,
  context: string,
  signal: AbortSignal,
  maximumBytes: number,
  decoding: ResponseTextDecoding = "utf-8-fatal",
  check: BodyCheck = BodyCheck.logOnly,
  onVerifiedBytes?: (bytes: Uint8Array, text: string) => void,
): Promise<string> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1)
    throw new Error(
      `${context} requires a positive integer response byte limit.`,
    );
  if (!response.body)
    throw new Error(`${context} has no body; retry the request.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const read = async () => {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximumBytes) {
        const oversize = new ProviderFailure({
          context,
          fault: { kind: "oversize", limitBytes: maximumBytes },
        });
        throw check.mode === "enforce"
          ? transientRejection(oversize)
          : oversize;
      }
      chunks.push(chunk.value);
    }
    const length = response.headers.get("content-length");
    if (
      length !== null &&
      !response.headers.has("content-encoding") &&
      (!/^\d+$/.test(length) || Number(length) !== bytes)
    )
      throw new ProviderFailure({
        context,
        fault: {
          kind: "truncated",
          evidence: "content-length",
          receivedBytes: bytes,
          declaredLength: length,
        },
      });
    let raw: Uint8Array | null = null;
    let text: string;
    try {
      if (onVerifiedBytes) {
        raw = Buffer.concat(chunks);
        chunks.length = 0;
        text = decodeResponseText(raw, decoding);
      } else {
        const decoder = new TextDecoder("utf-8", {
          fatal: decoding === "utf-8-fatal",
        });
        const parts: string[] = [];
        for (let i = 0; i < chunks.length; i++) {
          const piece = chunks[i];
          if (piece) parts.push(decoder.decode(piece, { stream: true }));
          chunks[i] = new Uint8Array(0);
        }
        chunks.length = 0;
        parts.push(decoder.decode());
        text = parts.join("");
      }
    } catch (cause) {
      throw new ProviderFailure({
        context,
        fault: {
          kind: "malformed-encoding",
          receivedBytes: bytes,
          detail: cause instanceof Error ? cause.message : String(cause),
        },
      });
    }
    const verified = BodyCheck.verify(
      check,
      text,
      context,
      response.url ?? null,
    );
    if (verified instanceof ProviderFailure) throw verified;
    if (onVerifiedBytes && raw) onVerifiedBytes(raw, verified);
    return verified;
  };
  let abort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
