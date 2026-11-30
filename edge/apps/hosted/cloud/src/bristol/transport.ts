import {
  ALSHNED_MAX_BYTES,
  bristolChallenge,
  isBristolDestination,
} from "@junkyard-index/crawlers/alshned";
import { Schema } from "effect";
import { Completion } from "../crawl-budget/protocol.ts";

const reason = Schema.Literals(["expired", "unanswered", "status", "challenge", "invalid-html"]);

export const Observation = Schema.Struct({
  outcome: Completion.fields.outcome,
  rejection: Schema.NullOr(reason),
});

type Observation = typeof Observation.Type;

export type Received = { observation: Observation; html: string };

type Send = (url: string, init: RequestInit) => Promise<Response>;

async function readHtml(response: Response) {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  try {
    while (true) {
      const part = await reader.read();

      if (part.done) break;
      bytes += part.value.byteLength;

      if (bytes > ALSHNED_MAX_BYTES) throw new Error("Response exceeds Bristol byte limit");
      chunks.push(part.value);
    }

    const length = response.headers.get("content-length");

    if (
      !bytes ||
      (length !== null &&
        !response.headers.has("content-encoding") &&
        (!/^\d+$/.test(length) || Number(length) !== bytes))
    )
      throw new Error("Incomplete Bristol body");

    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export async function receiveBristol(
  url: string,
  expires: number,
  now: () => number,
  send: Send,
): Promise<Received> {
  if (!isBristolDestination(url)) throw new Error("Destination outside the Bristol catalog.");

  const options: RequestInit = {
    method: "GET",
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(25000),
    headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
  };

  let response: Response;

  if (now() >= expires)
    return { observation: { outcome: { kind: "unanswered" }, rejection: "expired" }, html: "" };

  try {
    response = await send(url, options);
  } catch {
    return { observation: { outcome: { kind: "unanswered" }, rejection: "unanswered" }, html: "" };
  }

  const header = response.headers.get("retry-after");

  const outcome = {
    kind: "response" as const,
    status: response.status,
    challenge: response.headers.get("cf-mitigated")?.toLowerCase() === "challenge",
    retryAfter: header !== null && header.length > 256 ? "invalid overlength Retry-After" : header,
  };

  let html = "";
  let rejection: Observation["rejection"] = "invalid-html";

  try {
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/html") {
      html = await readHtml(response);
      outcome.challenge ||= bristolChallenge(html);

      if (
        !response.redirected &&
        (!response.url || response.url === url) &&
        !response.headers.has("content-range")
      )
        rejection = null;
    } else await response.body?.cancel();
  } catch {
    rejection = "invalid-html";
  }

  if (response.status !== 200) rejection = "status";

  if (outcome.challenge) rejection = "challenge";

  return { observation: { outcome, rejection }, html: rejection === null ? html : "" };
}
