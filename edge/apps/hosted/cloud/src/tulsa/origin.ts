import { TulsaControlUrls } from "@junkyard-index/crawlers/tulsa-transcript";
import type { Completion } from "../crawl-budget/protocol.ts";

const maxBytes = 2 * 1024 * 1024;

type Result = { outcome: typeof Completion.Type.outcome; bytes: Uint8Array | null };

export type TulsaOrigin = {
  send: (url: string, init: RequestInit) => Promise<Response>;
  wall: () => number;
  mono: () => number;
};

async function completeBody(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();

  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();

      if (part.done) break;
      size += part.value.byteLength;

      if (size > maxBytes) return null;
      parts.push(part.value);
    }

    signal.throwIfAborted();
    const declared = response.headers.get("content-length");

    if (!size || (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) !== size)))
      return null;
    const bytes = Buffer.concat(parts, size);
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);

    return bytes;
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

/** One fetch, with manual redirects, inside the outstanding physical charge. */
export async function receiveTulsa(
  url: string,
  expires: number,
  end: number,
  signal: AbortSignal,
  origin: TulsaOrigin,
): Promise<Result> {
  let outcome: typeof Completion.Type.outcome = { kind: "unanswered" };

  if (
    !TulsaControlUrls.some((control) => control === url) ||
    signal.aborted ||
    origin.mono() >= expires ||
    origin.wall() >= end
  )
    return { outcome, bytes: null };

  try {
    const response = await origin.send(url, {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      headers: {
        "user-agent": "JunkyardIndex/1.0",
        accept: "text/html",
        "accept-encoding": "identity",
      },
      signal,
    });

    const retry = response.headers.get("retry-after");
    outcome = {
      kind: "response",
      status: response.status,
      challenge: response.headers.get("cf-mitigated")?.toLowerCase() === "challenge",
      retryAfter: retry && retry.length > 256 ? "invalid overlength Retry-After" : retry,
    };
    const encoding = response.headers.get("content-encoding");

    if (
      response.status !== 200 ||
      outcome.challenge ||
      response.redirected ||
      (response.url && response.url !== url) ||
      response.headers.has("content-range") ||
      (encoding && encoding.toLowerCase() !== "identity") ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html"
    ) {
      await response.body?.cancel();

      return { outcome, bytes: null };
    }

    return { outcome, bytes: await completeBody(response, signal) };
  } catch {
    return { outcome, bytes: null };
  }
}
