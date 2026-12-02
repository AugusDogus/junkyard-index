import {
  isPullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import { Schema } from "effect";
import { Completion } from "../crawl-budget/protocol.ts";

export const observation = Schema.Struct({
  outcome: Completion.fields.outcome,
  rejection: Schema.NullOr(
    Schema.Literals(["expired", "unanswered", "challenge", "status", "invalid-body"]),
  ),
});

export type Received = { observation: typeof observation.Type; body: string };

export type Send = (url: string, options: RequestInit) => Promise<Response>;

export const maxBytes = 8 * 1024 * 1024;

export const permittedStatus = (request: PullapartRequest, status: number) =>
  status === 200 || (status === 404 && (request.kind === "image" || request.kind === "detail"));

async function readBody(response: Response) {
  const reader = response.body?.getReader();
  const declared = response.headers.get("content-length");
  let size = 0;
  const chunks: Uint8Array[] = [];

  try {
    if (reader) {
      while (true) {
        const part = await reader.read();

        if (part.done) break;
        size += part.value.byteLength;

        if (size > maxBytes) throw new RangeError();
        chunks.push(part.value);
      }
    }

    if (
      declared !== null &&
      !response.headers.has("content-encoding") &&
      (!/^\d+$/.test(declared) || Number(declared) !== size)
    )
      throw new Error("Incomplete response");

    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } finally {
    if (reader) {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  }
}

export async function receiveDocument(
  request: PullapartRequest,
  expires: number,
  now: () => number,
  send: Send,
): Promise<Received> {
  if (!isPullapartRequest(request)) throw new Error("Invalid Pull-A-Part request.");

  const options: RequestInit = {
    method: request.method,
    headers: { ...request.headers, "user-agent": "JunkyardIndex/1.0" },
    credentials: "omit",
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(25_000),
  };

  if (request.body !== undefined) options.body = request.body;

  if (now() >= expires)
    return { body: "", observation: { outcome: { kind: "unanswered" }, rejection: "expired" } };
  let response: Response;

  try {
    response = await send(request.url, options);
  } catch {
    return { body: "", observation: { outcome: { kind: "unanswered" }, rejection: "unanswered" } };
  }

  if (response.status < 100 || response.status > 599) {
    await response.body?.cancel();

    return { body: "", observation: { outcome: { kind: "unanswered" }, rejection: "unanswered" } };
  }

  const header = response.headers.get("retry-after");

  const outcome = {
    kind: "response" as const,
    status: response.status,
    challenge: response.headers.get("cf-mitigated")?.toLowerCase() === "challenge",
    retryAfter: header && header.length > 256 ? "invalid overlength Retry-After" : header,
  };

  let body = "";
  let rejection: Received["observation"]["rejection"] = null;

  try {
    body = await readBody(response);
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

    if (type === "text/html" || /^\s*</u.test(body))
      outcome.challenge ||=
        /\/cdn-cgi\/challenge-platform\/|cf-chl-|<title[^>]*>\s*(?:just a moment|access denied|attention required)/iu.test(
          body,
        );

    if (
      response.redirected ||
      (response.url && response.url !== request.url) ||
      response.headers.has("content-range")
    )
      rejection = "invalid-body";

    if (
      response.status === 200 &&
      (!body || !(type === "application/json" || type?.endsWith("+json")))
    )
      rejection = "invalid-body";
  } catch {
    rejection = "invalid-body";
  }

  if (!permittedStatus(request, response.status)) rejection = "status";

  if (outcome.challenge) rejection = "challenge";

  return { body, observation: { outcome, rejection } };
}
