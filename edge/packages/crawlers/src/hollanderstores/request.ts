import { hollanderBodyLimit } from "./roster.ts";
import { usesHollanderPaging, type HollanderYard } from "./yards.ts";

interface Post {
  yard: string | null;
  url: string;
  body: URLSearchParams;
  mime: "text/html" | "application/json";
  maxBytes: number;
  deadlineMs: number;
}

export function rosterPost(yard: HollanderYard, page: number): Post {
  if (!Number.isSafeInteger(page) || page < 1 || (!usesHollanderPaging(yard) && page !== 1))
    throw new Error("Invalid Hollander inventory page number.");
  const paged = usesHollanderPaging(yard);

  return {
    yard: yard.code,
    url: yard.websiteUrl + "VehicleDealerSearch" + (paged ? "?page=" + page : ""),
    body: new URLSearchParams({ hdnChangeDisplay: paged ? "list" : "card" }),
    mime: "text/html",
    maxBytes: hollanderBodyLimit(yard.code),
    deadlineMs: 300_000,
  };
}

export const vpicPost = (vins: readonly string[]): Post => ({
  yard: null,
  url: "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/",
  body: new URLSearchParams({ format: "json", data: vins.join(";") }),
  mime: "application/json",
  maxBytes: 4 * 1024 * 1024,
  deadlineMs: 120_000,
});

// The transport owns the shared request grant, cooldown, observation and the
// provider's three-second post-attempt spacing. It must observe failed HTTP
// statuses too. Every physical retry goes through that same transport.
export type HollanderTransport = (request: {
  yard: string | null;
  url: string;
  init: RequestInit;
}) => Promise<Response>;

export async function receiveHollanderPost(
  post: Post,
  transport: HollanderTransport,
  interrupted: AbortSignal,
) {
  const signal = AbortSignal.any([interrupted, AbortSignal.timeout(post.deadlineMs)]);
  signal.throwIfAborted();

  const response = await transport({
    yard: post.yard,
    url: post.url,
    init: {
      method: "POST",
      body: post.body,
      redirect: "manual",
      signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
        accept: post.mime,
        "accept-language": "en-US,en;q=0.9",
        "content-type": "application/x-www-form-urlencoded",
      },
    },
  });

  const reader = response.body?.getReader();

  if (!reader) throw new Error("Hollander POST returned no response body.");

  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };

  signal.addEventListener("abort", cancel, { once: true });

  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== post.url) ||
      response.headers.has("content-range") ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== post.mime
    )
      throw new Error(
        `Hollander POST expected complete HTTP 200 ${post.mime}, received ${response.status}.`,
      );
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts: string[] = [];
    let bytes = 0;

    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();

      if (part.done) break;
      bytes += part.value.byteLength;

      if (bytes > post.maxBytes)
        throw new Error("Hollander response exceeded the tenant byte limit.");
      parts.push(decoder.decode(part.value, { stream: true }));
    }

    const length = response.headers.get("content-length");

    if (
      length !== null &&
      !response.headers.has("content-encoding") &&
      (!/^\d+$/.test(length) || +length !== bytes)
    )
      throw new Error("Hollander POST body length differs from its declared Content-Length.");
    parts.push(decoder.decode());

    return parts.join("");
  } finally {
    signal.removeEventListener("abort", cancel);

    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
