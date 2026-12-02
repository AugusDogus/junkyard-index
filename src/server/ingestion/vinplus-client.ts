import { sharedProviderHostSlot } from "./shared-provider-host";
import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderResponse,
  withProviderDeadline,
  type ProviderRequestGate,
  type ProviderRetryPolicy,
} from "./provider-http-client";
import type { VinplusControl } from "./vinplus-parser";
import { VINPLUS_API, VINPLUS_TENANTS } from "./vinplus-configuration";
import { VinplusError } from "./vinplus-error";
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const vinplusRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1600 millis"))),
  );

/**
 * The VinPlus API answers HTTP 429 once a client passes its rate window, about
 * 700 requests an hour: on Dec 1 lone afternoon retries ran at full pace into
 * it at 12:36 and 15:36 and each failed a daily attempt, so the next retry
 * started over into the same window. No request is retried in place, which
 * would only send more requests into the window. A 429, a 5xx or a 20 s
 * timeout defers the chunk instead: a chunk that validated controls returns
 * that checkpoint, and the attempt waits 10, 20 and then 30 minutes (honoring
 * a longer Retry-After) so the hour rolls, rather than the shared-lane 15
 * minutes (`SHARED_LANE_DEFERRAL_COOLDOWN`), which cannot outlast it. Every
 * chunk that advances restarts the pause, so a crawl larger than the window
 * finishes in one attempt. `readVinplusControl` bounds headers and body with
 * a `VINPLUS_CONTROL_DEADLINE_MS` deadline, which defers; the request's own
 * timer also aborts the body and fails, so it only backstops that deadline
 * and must fire after it.
 */
export const VINPLUS_CONTROL_DEADLINE_MS = 20_000;
export const VINPLUS_REQUEST_RETRY = {
  timeoutMs: 25_000,
  retryLimit: 0,
  retryNetworkErrors: false,
  deferStatuses: [429, 500, 502, 503, 504],
  cooldown: {
    delayMs: 10 * 60_000,
    doubling: true,
    limitMs: 60 * 60_000,
  },
} as const satisfies Partial<ProviderRetryPolicy>;

/** No in-place retries. One deadline covers headers, bounded UTF-8 body and
 * interruption. */
export function readVinplusControl(
  control: VinplusControl,
  gate: ProviderRequestGate = vinplusRequestGate,
) {
  return gate(
    Effect.suspend(() => {
      const allowed =
        control.url === VINPLUS_API + "/searchVehicleHttp" ||
        control.url === VINPLUS_API + "/api/vehicle-groups" ||
        VINPLUS_TENANTS.some(
          (tenant) =>
            control.url ===
              `https://vinplus.texnrewards.com/parts/${tenant.slug}` ||
            control.url === VINPLUS_API + "/api/yard-info/" + tenant.yardId ||
            control.url ===
              VINPLUS_API +
                "/api/analytics/year-distribution?yard_id=" +
                tenant.yardId,
        );
      if (!allowed)
        return Effect.fail(
          VinplusError.create(
            "request destination",
            "Control is outside the verified public tenant endpoints",
          ),
        );
      return Effect.gen(function* () {
        const response = yield* fetchProviderResponse({
          url: control.url,
          yard: control.yard,
          context: "VinPlus " + control.url,
          method: control.body === null ? "GET" : "POST",
          body: control.body ?? undefined,
          redirect: "manual",
          headers: {
            "User-Agent":
              "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
            Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
            ...(control.body === null
              ? {}
              : { "Content-Type": "application/json" }),
          },
          retry: VINPLUS_REQUEST_RETRY,
        });
        let pending: Promise<string> | null = null;
        return yield* Effect.tryPromise({
          try: (interrupted) => {
            pending = document(control, response, interrupted);
            return pending;
          },
          catch: (cause) => cause,
        }).pipe(
          // Interruption returns only after the body reader is released.
          Effect.ensuring(
            Effect.promise(async () => {
              if (pending)
                await pending.then(
                  () => undefined,
                  () => undefined,
                );
            }),
          ),
        );
      }).pipe(
        Effect.mapError((cause) =>
          ProviderChunkClock.isDeferral(cause)
            ? cause
            : VinplusError.create(
                "request/body " + control.url,
                cause instanceof Error ? cause.message : String(cause),
              ),
        ),
        withProviderDeadline(
          "VinPlus " + control.url,
          VINPLUS_CONTROL_DEADLINE_MS,
          VINPLUS_REQUEST_RETRY.cooldown,
        ),
      );
    }),
  ).pipe(
    sharedProviderHostSlot(control.url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? VinplusError.create("shared host " + control.url, cause.message)
        : cause,
    ),
  );
}

async function document(
  control: VinplusControl,
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== control.url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== control.mime
  ) {
    await response.body?.cancel();
    throw new Error(
      `Expected complete HTTP 200 ${control.mime} at ${control.url}; received ${response.status}`,
    );
  }
  return readIPullUPullResponseText(
    response,
    "VinPlus " + control.url,
    signal,
    4 * 1024 * 1024,
  );
}
