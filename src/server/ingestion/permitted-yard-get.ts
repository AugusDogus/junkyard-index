// Use the installed transport in both Node and Bun. Bun's built-in undici
// shim lacks Client.compose and cannot guard the socket dispatch.
import { Client, DecoratorHandler, fetch as wireFetch } from "undici/index.js";
import type { BristolRun } from "./bristol-run";
import { bristolRequestOrigin, withCrawlYard } from "./crawl-traffic";
import {
  admitCrawlDocument,
  type CrawlDocumentAttempt,
  finishYardGet,
  type AttemptOutcome,
  type CrawlBudget,
  type YardAttempt,
} from "./crawl-permit";

export type CrawlDocumentResponse = Pick<
  Response,
  "status" | "headers" | "url" | "redirected" | "body"
>;

export type CrawlDocumentReceipt = {
  readonly id: string;
  readonly receivedAt: number;
  readonly markChallenge: () => void;
};
type DocumentReader<T> = (
  response: CrawlDocumentResponse,
  receipt: CrawlDocumentReceipt,
) => Promise<T>;

export function permittedCrawlDocument<T>(
  budget: CrawlBudget,
  attempt: CrawlDocumentAttempt,
  headers: Record<string, string>,
  signal: AbortSignal,
  read: DocumentReader<T>,
  fallback?: BristolRun,
): Promise<T> {
  return sendDocument(
    budget,
    attempt,
    headers,
    signal,
    read,
    fallback ? { origin: undefined, fallback } : undefined,
  );
}

export function permittedYardGet<T>(
  budget: CrawlBudget,
  attempt: YardAttempt & { readonly bristolOrigin?: string },
  headers: Record<string, string>,
  signal: AbortSignal,
  read: (response: CrawlDocumentResponse) => Promise<T>,
  fallback?: BristolRun,
): Promise<T> {
  return sendDocument(
    budget,
    {
      source: attempt.source,
      destination: {
        kind: "inventory",
        localYard: attempt.yard,
        url: attempt.url,
      },
      wire: { method: "GET" },
    },
    headers,
    signal,
    read,
    { origin: attempt.bristolOrigin, fallback },
  );
}

async function sendDocument<T>(
  budget: CrawlBudget,
  attempt: CrawlDocumentAttempt,
  headers: Record<string, string>,
  signal: AbortSignal,
  read: DocumentReader<T>,
  bristol?: { origin: string | undefined; fallback: BristolRun | undefined },
): Promise<T> {
  const { destination, wire } = attempt;
  if (
    (destination.kind !== "inventory" &&
      destination.kind !== "discovery" &&
      destination.kind !== "group") ||
    (destination.kind === "group" &&
      (!attempt.native || destination.method !== wire.method)) ||
    (destination.kind === "discovery" &&
      (destination.method !== "GET" || wire.method !== "GET")) ||
    (wire.method !== "GET" &&
      (wire.method !== "POST" || typeof wire.body !== "string"))
  )
    throw new Error(
      "Unsupported crawl request. Check the destination kind, wire method and native request identity.",
    );
  const { url } = destination;
  const yard =
    destination.kind === "inventory"
      ? destination.localYard
      : destination.kind === "group" && destination.localYards.length === 1
        ? destination.localYards[0]
        : undefined;
  // Snapshot the bytes and headers before asynchronous admission.
  const method = wire.method;
  const payload = wire.method === "POST" ? wire.body : undefined;
  const requestHeaders = { ...headers };
  const client = new Client(new URL(url).origin, {
    pipelining: 0,
    allowH2: false,
  });
  let attemptId: string | undefined;
  const observation: { outcome: AttemptOutcome; receivedAt?: number } = {
    outcome: { kind: "unanswered" },
  };
  try {
    const grant = await admitCrawlDocument(
      budget,
      attempt,
      signal,
      bristol?.fallback,
    );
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
                const retryAfter = observed.get("retry-after");
                observation.receivedAt = Date.now();
                observation.outcome = {
                  kind: "response",
                  status,
                  challenge:
                    observed.get("cf-mitigated")?.toLowerCase() === "challenge",
                  retryAfter:
                    retryAfter && retryAfter.length > 256
                      ? "invalid overlength Retry-After"
                      : retryAfter,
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
      withCrawlYard(url, yard, () =>
        wireFetch(url, {
          method,
          body: payload,
          headers: requestHeaders,
          redirect: "manual",
          signal,
          dispatcher,
        }),
      );
    const response = await (
      bristol?.origin === undefined
        ? send()
        : bristolRequestOrigin.run(bristol.origin, send)
    ).catch((cause: unknown) => {
      if (!used)
        throw new Error(
          "Crawl attempt " + grant.id + " did not reach socket dispatch.",
          { cause },
        );
      throw new Error(
        "Crawl attempt " +
          grant.id +
          " reached socket dispatch but no complete response was returned. Reconcile the attempt before retrying.",
        { cause },
      );
    });
    const body = response.body;
    if (body !== null && !(body instanceof ReadableStream))
      throw new Error(
        "The crawler transport returned an unsupported response stream.",
      );
    const received = observation.outcome;
    const receivedAt = observation.receivedAt;
    if (received.kind !== "response" || receivedAt === undefined)
      throw new Error(
        "No terminal headers recorded for crawl attempt " +
          grant.id +
          ". Reconcile the attempt.",
      );
    const result = await read(
      {
        status: response.status,
        redirected: response.redirected,
        url: response.url,
        headers: new Headers([...response.headers]),
        body,
      },
      {
        id: grant.id,
        receivedAt,
        markChallenge() {
          received.challenge = true;
        },
      },
    );
    if (!bristol && received.challenge)
      throw new Error(
        "The origin challenged admitted crawl attempt " +
          grant.id +
          ". Wait for its shared cooldown.",
      );
    return result;
  } finally {
    // Wait for terminal transport cleanup before releasing the shared scopes.
    await client.destroy();
    if (attemptId !== undefined)
      await finishYardGet(budget, attemptId, observation.outcome);
  }
}
