import {
  isTransientOriginStatus,
  singleTransientResend,
} from "./transient-status";
import { Data, Duration, Effect, Either } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  type DeferralCooldown,
  type ProviderTurnDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  BEAVERS_ORIGIN,
  beaversDetailUrl,
  beaversDonorId,
  beaversPage,
} from "./beavers-yard-metadata";

export class BeaversProviderError extends Data.TaggedError(
  "BeaversProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    return `Beaver's ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}. Previous inventory and the last validated checkpoint are preserved. Inspect the native response before resuming.`;
  }
}
export type BeaversResponse =
  | { kind: "redirect"; url: string }
  | { kind: "html"; body: string };
export const BEAVERS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const BEAVERS_REQUEST_GAP_MS = 1_600;
export const BEAVERS_REQUEST_TIMEOUT_MS = 30_000;
export const BEAVERS_REQUEST_ATTEMPTS = 3;
export const BEAVERS_RETRY_BASE_DELAY_MS = 2_000;
export const BEAVERS_TRANSIENT_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 30 * 60_000,
} as const satisfies DeferralCooldown;
const BEAVERS_ABORT_BACKSTOP_MS = 5_000;
const BEAVERS_ATTEMPT_WORK_MS =
  BEAVERS_REQUEST_TIMEOUT_MS + BEAVERS_REQUEST_GAP_MS + 5_000;
const BEAVERS_TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);
const BEAVERS_TRANSIENT_MESSAGE_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN)\b|socket connection was closed unexpectedly|the operation timed out|fetch failed|terminated/i;

const serial = Effect.runSync(Effect.makeSemaphore(1));
export const beaversRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(BEAVERS_REQUEST_GAP_MS))),
  );

class BeaversStatusRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class BeaversTimeoutError extends Error {}

function isTransientBeaversCause(cause: unknown, depth = 0): boolean {
  if (depth > 4 || cause === null || cause === undefined) return false;
  if (cause instanceof BeaversTimeoutError) return true;
  if (cause instanceof BeaversStatusRefusal)
    return isTransientOriginStatus(cause.status);
  if (
    cause instanceof DOMException &&
    (cause.name === "TimeoutError" || cause.name === "AbortError")
  )
    return true;
  if (cause instanceof Error) {
    if (cause.name === "TimeoutError" || cause.name === "AbortError")
      return true;
    const code = "code" in cause ? cause.code : undefined;
    if (typeof code === "string" && BEAVERS_TRANSIENT_CODES.has(code))
      return true;
    if (BEAVERS_TRANSIENT_MESSAGE_RE.test(cause.message)) return true;
    if ("cause" in cause && cause.cause !== undefined)
      return isTransientBeaversCause(cause.cause, depth + 1);
  }
  return false;
}

async function document(
  url: string,
  route: string | null,
  signal: AbortSignal,
): Promise<BeaversResponse> {
  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
  });
  if (
    response.status !== (route ? 302 : 200) ||
    response.redirected ||
    response.headers.has("content-range") ||
    (response.url && response.url !== url) ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const failure = new BeaversStatusRefusal(
      response.status,
      `Expected complete native HTTP ${route ? 302 : 200} HTML, received ${response.status}`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; response cancellation failed",
      );
    }
    throw failure;
  }
  if (route) {
    const location = response.headers.get("location");
    const expected = beaversDetailUrl(url);
    await response.body?.cancel();
    if (
      location === null ||
      URL.parse(location, BEAVERS_ORIGIN)?.href !== expected
    )
      throw new Error(
        "Published donor redirect left its tenant 503 identifier",
      );
    return { kind: "redirect", url: expected };
  }
  return {
    kind: "html",
    body: await readIPullUPullResponseText(
      response,
      "Beaver's " + url,
      signal,
      BEAVERS_MAX_RESPONSE_BYTES,
    ),
  };
}
export function fetchBeaversPage(
  url: string,
  gate: ProviderRequestGate,
  options: { deferTransient?: boolean } = {},
): Effect.Effect<
  BeaversResponse,
  BeaversProviderError | ProviderNotReadyDeferred | ProviderTurnDeferred
> {
  const { deferTransient = false } = options;
  const route = beaversDonorId(url, "route");
  if (beaversPage(url) === null && !route && !beaversDonorId(url, "detail"))
    return Effect.fail(
      new BeaversProviderError({
        operation: "destination",
        cause: "Request is outside the published tenant 503 inventory",
      }),
    );
  const singleAttempt = gate(
    Effect.suspend(() => {
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(
        BEAVERS_REQUEST_TIMEOUT_MS + BEAVERS_ABORT_BACKSTOP_MS,
      );
      let pending: Promise<BeaversResponse> | null = null;
      return Effect.tryPromise({
        try: (interrupted) => {
          pending = document(
            url,
            route,
            AbortSignal.any([lifetime.signal, interrupted, deadline]),
          );
          return pending;
        },
        catch: (cause) => cause,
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
          duration: Duration.millis(BEAVERS_REQUEST_TIMEOUT_MS),
          onTimeout: () =>
            new BeaversTimeoutError(
              `Beaver's combined request/body deadline exceeded ${BEAVERS_REQUEST_TIMEOUT_MS / 1_000} seconds`,
            ),
        }),
      );
    }),
  );

  return Effect.gen(function* () {
    const mayResend = singleTransientResend();
    for (let attempt = 1; ; attempt++) {
      const backoffMs =
        attempt === 1 ? 0 : BEAVERS_RETRY_BASE_DELAY_MS * 2 ** (attempt - 2);
      if (
        !(yield* ProviderChunkClock.workFits(
          backoffMs + BEAVERS_ATTEMPT_WORK_MS,
        ))
      )
        return yield* Effect.flip(
          ProviderChunkClock.deferred("Beaver's", "allowance"),
        );
      if (backoffMs > 0) yield* Effect.sleep(backoffMs);
      const outcome = yield* Effect.either(singleAttempt);
      if (Either.isRight(outcome)) return outcome.right;
      const cause = outcome.left;
      if (!isTransientBeaversCause(cause))
        return yield* new BeaversProviderError({ operation: url, cause });
      if (
        attempt < BEAVERS_REQUEST_ATTEMPTS &&
        (!(cause instanceof BeaversStatusRefusal) || mayResend(cause.status))
      )
        continue;
      if (deferTransient) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        return yield* new ProviderNotReadyDeferred({
          provider: "Beaver's " + url,
          detail: `Transient network/origin error after ${attempt} attempts (${detail}); backing off before resuming the last validated checkpoint.`,
          cooldown: BEAVERS_TRANSIENT_COOLDOWN,
        });
      }
      return yield* new BeaversProviderError({ operation: url, cause });
    }
  });
}
