import { configuredCrawlBudget, CrawlAdmissionError } from "./crawl-permit";
import {
  permittedCrawlDocument,
  permittedYardGet,
  type CrawlDocumentResponse,
} from "./permitted-yard-get";
import {
  readTulsaObservation,
  tulsaControlUrls,
  tulsaKey,
  tulsaMode,
  type TulsaTransport,
} from "./tulsa-transport";
import { Effect } from "effect";
import { fetchCrawlDocument } from "./crawl-traffic";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  CHASENCARS_YARD,
  CHASENCARS_YARD_URL,
  CHASENCARS_CATALOG,
  CHASENCARS_OWNER,
} from "./chasencars-yard-metadata";

export class ChasencarsProviderError extends Error {
  readonly tag = "ChasencarsProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Chase N Cars ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and resume from the last validated checkpoint.`,
      { cause },
    );
  }
}
export const CHASENCARS_MAX_BODY_BYTES = 2 * 1024 * 1024;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const chasencarsRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1600 millis"))),
  );

type Bound = { transport: TulsaTransport; ordinal: number };
async function document(
  url: string,
  signal: AbortSignal,
  bound?: Bound,
): Promise<string> {
  const budget = configuredCrawlBudget();
  if (
    tulsaMode() !== bound?.transport.mode ||
    (bound && (!budget || tulsaControlUrls[bound.ordinal] !== url))
  )
    throw Error(
      "Configured Tulsa transport requires its exact durable run, control and admission service.",
    );
  const headers = { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" };
  const read = (response: CrawlDocumentResponse) =>
    readHtml(response, url, signal);
  if (budget && bound) {
    const { transport, ordinal } = bound;
    if (transport.mode === "paired")
      return readTulsaObservation(
        budget,
        { day: transport.day, runId: transport.runId },
        ordinal,
        url,
        signal,
      );
    return permittedCrawlDocument(
      budget,
      {
        source: "chasencars",
        destination: {
          kind: "group",
          method: "GET",
          localYards: ["tulsa"],
          url,
        },
        wire: { method: "GET" },
        native: {
          runId: transport.runId,
          logicalKeySha256: tulsaKey(transport.day, ordinal),
        },
      },
      headers,
      signal,
      read,
      { day: transport.day, runId: transport.runId },
    );
  }
  if (budget)
    return permittedYardGet(
      budget,
      { source: "chasencars", yard: "tulsa", url },
      headers,
      signal,
      read,
    );
  return read(
    await fetchCrawlDocument(
      url,
      { method: "GET", redirect: "manual", signal, headers },
      CHASENCARS_YARD.code,
    ),
  );
}
async function readHtml(
  response: CrawlDocumentResponse,
  url: string,
  signal: AbortSignal,
) {
  const expected = "text/html";
  if (
    response.status !== 200 ||
    response.headers.get("cf-mitigated")?.toLowerCase() === "challenge" ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== expected
  ) {
    const failure = new Error(
      `Expected complete owned HTTP200 ${expected} at ${url}; received HTTP${response.status}`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; unread body cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Chase N Cars " + url,
    signal,
    CHASENCARS_MAX_BODY_BYTES,
  );
}

/** No retries. The gate owns the entire request/body lifetime and completion gap. */
export function readChasencarsPage(
  url: string,
  gate: ProviderRequestGate = chasencarsRequestGate,
  bound?: Bound,
) {
  return gate(
    Effect.suspend(() => {
      if (
        ![CHASENCARS_YARD_URL, CHASENCARS_CATALOG, CHASENCARS_OWNER].includes(
          url,
        )
      )
        return Effect.fail(
          new ChasencarsProviderError(
            "destination",
            "URL is outside the verified native inventory controls",
          ),
        );
      const lifetime = new AbortController(),
        deadline = AbortSignal.timeout(20_000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = document(
            url,
            AbortSignal.any([lifetime.signal, deadline, interruption]),
            bound,
          );
          return pending;
        },
        catch: (cause) =>
          cause instanceof CrawlAdmissionError
            ? cause
            : new ChasencarsProviderError("request/body " + url, cause),
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
        Effect.timeoutFail({
          duration: "20 seconds",
          onTimeout: () =>
            new ChasencarsProviderError(
              "request/body " + url,
              "Combined request and body deadline exceeded 20 seconds",
            ),
        }),
      );
    }),
  );
}
