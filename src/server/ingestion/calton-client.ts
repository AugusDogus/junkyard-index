import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Effect } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { carryRejection } from "./ingestion-validation";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  type DeferralCooldown,
} from "./provider-chunk-clock";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";
import { CALTON_MAKES, CALTON_ROOT, CaltonError } from "./calton-contract";
import { caltonOwnedUrl } from "./calton-html";
import { CALTON_YARD } from "./calton-configuration";

/** Saved census: largest observed body 1,240,697 bytes at 493 Accord cards.
 * This matches the capture's 2 MiB guard, not the small test graph. */
export const CALTON_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Calton's larger WordPress model pages (e.g. Accord ~1.2 MiB) occasionally
 * exceed the 20 s shared URG lane timeout; allow 30 s for Calton only while
 * keeping `URG_LANE_REQUEST_RETRY.timeoutMs = 20_000` for every other source. */
export const CALTON_REQUEST_TIMEOUT_MS = 30_000;
export const CALTON_REQUEST_RETRY = {
  ...URG_LANE_REQUEST_RETRY,
  timeoutMs: CALTON_REQUEST_TIMEOUT_MS,
} as const;
/** Pace Calton at 3.5 s/request to match URG's `gapMs` on the shared `urg:aws`
 * ALB lane, since the ingestion container runs without the Vercel-scoped
 * `sharedProviderHostTurn` lease gap. */
export const CALTON_REQUEST_GAP_MS = 3_500;
export const CALTON_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const caltonRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(CALTON_REQUEST_GAP_MS))),
  );

/** Owned complete HTML only: a refused envelope captures diagnostics and cancels its unread body. */
async function document(
  response: Response,
  url: string,
  signal: AbortSignal,
  deferHttp403 = false,
): Promise<string> {
  if (response.status === 403 && deferHttp403) {
    const { diagnostics } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    throw new ProviderNotReadyDeferred({
      provider: "Calton " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: CALTON_MID_CRAWL_403_COOLDOWN,
    });
  }
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected complete owned HTTP 200 text/html at ${url}; received HTTP ${response.status}${diagnostics}`,
    );
    if (cancelError !== null) {
      throw new AggregateError(
        [failure, cancelError],
        failure.message + "; unread response cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Calton " + url,
    signal,
    CALTON_MAX_BODY_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** One request/body lifetime with no in-place retry, redirects or hidden
 * detail endpoint. HTTP 429, a 5xx and a 30 s timeout defer the chunk through
 * the shared client (`CALTON_REQUEST_RETRY`), and mid-crawl HTTP 403 defers
 * with `CALTON_MID_CRAWL_403_COOLDOWN` when `deferHttp403` is enabled, so the
 * crawl keeps its validated pages. Callers pace it with `caltonRequestGate`
 * outside the shared host turn, so the gate does not hold the lane. */
export function readCaltonPage(
  url: string,
  options: { deferHttp403?: boolean; proxy?: string } = {},
) {
  const { deferHttp403 = false, proxy = IngestionProxy.stickyFromEnv() } =
    options;
  return Effect.suspend(() => {
    const parsed = caltonOwnedUrl(url);
    if (
      !parsed ||
      parsed.href !== url ||
      (![CALTON_ROOT, CALTON_MAKES].includes(url) &&
        !/^\/parts\/[^/]+(?:\/[^/]+)?$/.test(parsed.pathname))
    )
      return Effect.fail(
        CaltonError.create(
          "request destination",
          "URL is outside the owned root/make/model graph: " + url,
        ),
      );
    return fetchProviderBody({
      url,
      yard: CALTON_YARD.code,
      proxy,
      context: "Calton " + url,
      redirect: "manual",
      headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
        referer: CALTON_ROOT,
        fetchSite: "same-origin",
      }),
      retry: CALTON_REQUEST_RETRY,
      read: (response, signal) => document(response, url, signal, deferHttp403),
    }).pipe(
      Effect.mapError((cause) =>
        ProviderChunkClock.isDeferral(cause)
          ? cause
          : carryRejection(
              cause,
              CaltonError.create(
                "request/body " + url,
                cause instanceof Error ? cause.message : String(cause),
              ),
            ),
      ),
    );
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? CaltonError.create("shared host " + url, cause.message)
        : cause,
    ),
  );
}
