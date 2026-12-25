import { Effect } from "effect";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import { hasHttpPaginationLink } from "./provider-http-pagination";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { harrysChallengeCookie } from "./harrys-challenge";
import {
  HARRYS_OWNER,
  HARRYS_MAX_PAGES,
  harrysPageUrl,
} from "./harrys-yard-metadata";
export class HarrysProviderError extends Error {
  readonly tag = "HarrysProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Harry's ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native response and resume the last validated checkpoint.`,
      { cause },
    );
  }
}
const semaphore = Effect.runSync(Effect.makeSemaphore(1));
export const harrysRequestGate: ProviderRequestGate = (request) =>
  semaphore.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("3500 millis"))),
  );
let session: { cookie: string; expires: number } | null = null;
const HARRYS_TRANSIENT_MAX_ATTEMPTS = 3;
const HARRYS_REFUSAL_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const;

export function resetHarrysSessionForTest() {
  session = null;
}

function harrysResponseDiagnostics(response: Response): string {
  const details: string[] = [];
  for (const name of [
    "server",
    "cf-ray",
    "x-sucuri-id",
    "x-sucuri-block",
    "cf-mitigated",
  ]) {
    const value = response.headers.get(name)?.trim();
    if (value) details.push(`${name}=${value}`);
  }
  return details.length > 0 ? ` (${details.join(", ")})` : "";
}

function isMidCrawlHarrysUrl(url: string): boolean {
  return url !== HARRYS_OWNER && url !== harrysPageUrl(0);
}

function isTransientHarrysError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const code = (cause as { code?: unknown }).code;
  if (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "ECONNREFUSED"
  )
    return true;
  return /ECONNRESET|ETIMEDOUT|socket connection was closed|timed out|aborted due to timeout|network error/i.test(
    cause.message,
  );
}

function request(url: string, gate: ProviderRequestGate, retryDelayMs = 1_500) {
  return gate(
    Effect.tryPromise({
      try: async (interruption) => {
        let lastError: unknown;
        let retriedStaleSession = false;
        for (
          let attempt = 1;
          attempt <= HARRYS_TRANSIENT_MAX_ATTEMPTS;
          attempt++
        ) {
          const signal = AbortSignal.any([
            interruption,
            AbortSignal.timeout(25_000),
          ]);
          const sentSessionCookie =
            session !== null && session.expires > Date.now();
          let response: Response;
          try {
            response = await fetch(url, {
              redirect: "manual",
              signal,
              headers: {
                "User-Agent": "Mozilla/5.0",
                Accept: "text/html",
                "Cache-Control": "no-cache",
                ...(sentSessionCookie && session
                  ? { Cookie: session.cookie }
                  : {}),
              },
            });
          } catch (cause) {
            if (
              !interruption.aborted &&
              isTransientHarrysError(cause) &&
              attempt < HARRYS_TRANSIENT_MAX_ATTEMPTS
            ) {
              lastError = cause;
              if (retryDelayMs > 0)
                await new Promise((resolve) =>
                  setTimeout(resolve, retryDelayMs * attempt),
                );
              continue;
            }
            throw cause;
          }
          if (response.status === 403 || response.status === 429) {
            session = null;
            if (
              response.status === 403 &&
              sentSessionCookie &&
              !retriedStaleSession
            ) {
              retriedStaleSession = true;
              await response.body?.cancel();
              if (retryDelayMs > 0)
                await new Promise((resolve) =>
                  setTimeout(resolve, retryDelayMs),
                );
              continue;
            }
            const parsedRetryAfter = parseRetryAfterMs(
              response.headers.get("retry-after"),
              Date.now(),
            );
            const retryAfterMs = parsedRetryAfter > 0 ? parsedRetryAfter : null;
            const diagnostics = harrysResponseDiagnostics(response);
            await response.body?.cancel();
            if (response.status === 429 || isMidCrawlHarrysUrl(url)) {
              throw new ProviderRefusedDeferred({
                failure: new ProviderFailure({
                  context: `Harry's ${url}${diagnostics}`,
                  fault:
                    response.status === 429
                      ? { kind: "rate-limited", status: 429, retryAfterMs }
                      : {
                          kind: "origin-unavailable",
                          status: response.status,
                          retryAfterMs,
                        },
                }),
                cooldown: HARRYS_REFUSAL_COOLDOWN,
              });
            }
            throw new Error(
              `Expected complete owned HTTP200 HTML or the known HTTP307 challenge at ${url}; received HTTP${response.status}${diagnostics}`,
            );
          }
          if (
            response.status >= 500 &&
            attempt < HARRYS_TRANSIENT_MAX_ATTEMPTS
          ) {
            await response.body?.cancel();
            lastError = new Error(
              `Expected complete owned HTTP200 HTML or the known HTTP307 challenge at ${url}; received HTTP${response.status}`,
            );
            if (retryDelayMs > 0)
              await new Promise((resolve) =>
                setTimeout(resolve, retryDelayMs * attempt),
              );
            continue;
          }
          const valid =
            (response.status === 200 || response.status === 307) &&
            !response.redirected &&
            (!response.url || response.url === url) &&
            !response.headers.has("content-range") &&
            !hasHttpPaginationLink(response.headers) &&
            response.headers
              .get("content-type")
              ?.split(";")[0]
              ?.trim()
              .toLowerCase() === "text/html";
          if (!valid) {
            const diagnostics = harrysResponseDiagnostics(response);
            await response.body?.cancel();
            throw new Error(
              `Expected complete owned HTTP200 HTML or the known HTTP307 challenge at ${url}; received HTTP${response.status}${diagnostics}`,
            );
          }
          const raw = await readIPullUPullResponseText(
            response,
            "Harry's " + url,
            signal,
            response.status === 307 ? 16_384 : 2 * 1024 * 1024,
          );
          return { status: response.status, raw };
        }
        throw lastError;
      },
      catch: (cause) => cause,
    }).pipe(
      ProviderChunkClock.wrapFailure(
        (cause) => new HarrysProviderError("request/body " + url, cause),
      ),
    ),
  );
}
/** At most one challenge and one retry per native GET. The public cookie is
 * process-local, never persisted in workflow checkpoints. */
export function readHarrysPage(
  url: string,
  gate: ProviderRequestGate = harrysRequestGate,
  retryDelayMs?: number,
) {
  return Effect.gen(function* () {
    if (
      url !== HARRYS_OWNER &&
      !Array.from({ length: HARRYS_MAX_PAGES }, (_, i) =>
        harrysPageUrl(i),
      ).includes(url)
    )
      return yield* Effect.fail(
        new HarrysProviderError(
          "destination",
          "URL is outside the qualified native inventory",
        ),
      );
    let result = yield* request(url, gate, retryDelayMs);
    if (result.status === 307) {
      const cookie = yield* Effect.try({
        try: () => harrysChallengeCookie(result.raw),
        catch: (cause) => new HarrysProviderError("Sucuri challenge", cause),
      });
      session = { cookie, expires: Date.now() + 86_000_000 };
      result = yield* request(url, gate, retryDelayMs);
    }
    if (result.status !== 200)
      return yield* Effect.fail(
        new HarrysProviderError(
          "Sucuri challenge",
          "Cookie retry remained challenged; challenge or request identity changed",
        ),
      );
    return result.raw;
  });
}
