import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Data, Effect } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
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
import {
  CENTRAL_MAKES,
  CENTRAL_ROOT,
  CENTRAL_YARD,
  centralBrowsePath,
} from "./central-yard-metadata";

export class CentralProviderError extends Data.TaggedError(
  "CentralProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Central ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

/** Pace Central at 3.5 s/request to match URG's `gapMs` on the shared
 * `urg:aws` ALB lane, since the ingestion container runs without the
 * Vercel-scoped `sharedProviderHostTurn` lease gap. */
export const CENTRAL_REQUEST_GAP_MS = 3_500;
export const CENTRAL_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const centralRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(CENTRAL_REQUEST_GAP_MS))),
  );

async function readCentralDocument(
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
      provider: "Central " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: CENTRAL_MID_CRAWL_403_COOLDOWN,
    });
  }
  if (
    response.status !== 200 ||
    response.redirected ||
    response.headers.has("content-range") ||
    (response.url && response.url !== url) ||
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
    const refusal = new Error(
      "Expected complete unredirected Central HTTP200 text/html, received " +
        response.status +
        diagnostics,
    );
    if (cancelError !== null) {
      throw new AggregateError(
        [refusal, cancelError],
        refusal.message +
          "; cancelling its unread response body also failed. Inspect both failures before resuming.",
      );
    }
    throw refusal;
  }
  return await readIPullUPullResponseText(
    response,
    "Central " + url,
    signal,
    2 * 1024 * 1024,
    BodyCheck.enforce("document"),
  );
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. HTTP
 * 429, a 5xx and a 20 s timeout defer the chunk through the shared client
 * (`URG_LANE_REQUEST_RETRY`), and mid-crawl HTTP 403 defers with
 * `CENTRAL_MID_CRAWL_403_COOLDOWN` when `deferHttp403` is enabled, so it keeps
 * its validated pages. */
export function fetchCentralPage(
  url: string,
  options: { deferHttp403?: boolean; proxy?: string } = {},
) {
  const { deferHttp403 = false, proxy = IngestionProxy.stickyFromEnv() } =
    options;
  return Effect.suspend(() => {
    if (
      ![CENTRAL_ROOT, CENTRAL_MAKES].includes(url) &&
      !centralBrowsePath(url, 1) &&
      !centralBrowsePath(url, 2)
    )
      return Effect.fail(
        new Error("Destination is outside the finite Central browse graph"),
      );
    return fetchProviderBody({
      url,
      receipt: true,
      yard: CENTRAL_YARD.code,
      proxy,
      context: "Central " + url,
      redirect: "manual",
      headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
        referer: CENTRAL_ROOT,
        fetchSite: "same-origin",
      }),
      retry: URG_LANE_REQUEST_RETRY,
      read: (response, signal) =>
        readCentralDocument(response, url, signal, deferHttp403),
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new CentralProviderError({ operation: url, cause }),
    ),
  );
}
