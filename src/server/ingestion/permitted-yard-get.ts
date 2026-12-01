// Use the installed transport in both Node and Bun. Bun's built-in undici
// shim lacks Client.compose and cannot guard the socket dispatch.
import { Client, DecoratorHandler, fetch as wireFetch } from "undici/index.js";
import type { BristolRun } from "./bristol-run";
import { bristolRequestOrigin, withCrawlYard } from "./crawl-traffic";
import {
  admitYardGet,
  finishYardGet,
  type AttemptOutcome,
  type CrawlBudget,
  type YardAttempt,
} from "./crawl-permit";

export type CrawlDocumentResponse = Pick<
  Response,
  "status" | "headers" | "url" | "redirected" | "body"
>;

export async function permittedYardGet<T>(
  budget: CrawlBudget,
  attempt: YardAttempt & { readonly bristolOrigin?: string },
  headers: Record<string, string>,
  signal: AbortSignal,
  read: (response: CrawlDocumentResponse) => Promise<T>,
  fallback?: BristolRun,
): Promise<T> {
  const client = new Client(new URL(attempt.url).origin, {
    pipelining: 0,
    allowH2: false,
  });
  let attemptId: string | undefined;
  let outcome: AttemptOutcome = { kind: "unanswered" };
  try {
    const grant = await admitYardGet(budget, attempt, signal, fallback);
    attemptId = grant.id;
    let used = false;
    const dispatcher = client.compose(
      (dispatch) => (options, handler) =>
        dispatch(
          { ...options, idempotent: false },
          Object.assign(new DecoratorHandler(handler), {
            // Undici HTTP/1 calls onConnect on the writable socket, before headers,
            // including on a redispatch. A check around fetch alone misses that queue.
            onConnect(abort: (reason?: Error) => void) {
              if (
                signal.aborted ||
                used ||
                performance.now() >= grant.expires
              ) {
                abort(
                  new Error(
                    "Crawl permit expired, was spent, or its request was interrupted before dispatch.",
                  ),
                );
                return;
              }
              used = true;
              handler.onConnect?.(abort);
            },
            onHeaders(
              status: number,
              raw: Buffer[],
              resume: () => void,
              statusText: string,
            ) {
              if (status >= 200) {
                const observed = new Headers();
                for (let i = 0; i + 1 < raw.length; i += 2) {
                  const name = raw[i],
                    value = raw[i + 1];
                  if (name && value)
                    observed.append(
                      name.toString("latin1"),
                      value.toString("latin1"),
                    );
                }
                outcome = {
                  kind: "response",
                  status,
                  challenge:
                    observed.get("cf-mitigated")?.toLowerCase() === "challenge",
                  retryAfter: observed.get("retry-after"),
                };
              }
              return (
                handler.onHeaders?.(status, raw, resume, statusText) ?? true
              );
            },
          }),
        ),
    );
    const send = () =>
      withCrawlYard(attempt.url, attempt.yard, () =>
        wireFetch(attempt.url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal,
          dispatcher,
        }),
      );
    const response = await (attempt.bristolOrigin === undefined
      ? send()
      : bristolRequestOrigin.run(attempt.bristolOrigin, send));
    const body = response.body;
    if (body !== null && !(body instanceof ReadableStream))
      throw new Error(
        "The crawler transport returned an unsupported response stream.",
      );
    return await read({
      status: response.status,
      redirected: response.redirected,
      url: response.url,
      headers: new Headers([...response.headers]),
      body,
    });
  } finally {
    // Wait for terminal transport cleanup before releasing the shared scopes.
    await client.destroy();
    if (attemptId !== undefined)
      await finishYardGet(budget, attemptId, outcome);
  }
}
