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
  SCOTTS_YARD,
  SCOTTS_MAKES,
  SCOTTS_ROOT,
  scottsBrowsePath,
} from "./scotts-yard-metadata";

export class ScottsProviderError extends Data.TaggedError(
  "ScottsProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Scotts ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

/** Scotts already paces more conservatively than URG's 3.5 s `gapMs` on the
 * shared `urg:aws` ALB lane; keep 5 s/request and serialize module-wide. */
export const SCOTTS_REQUEST_GAP_MS = 5_000;
export const SCOTTS_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const scottsRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(SCOTTS_REQUEST_GAP_MS))),
  );

async function readScottsDocument(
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
      provider: "Scotts " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: SCOTTS_MID_CRAWL_403_COOLDOWN,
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
      "Expected complete unredirected Scotts HTTP200 text/html, received " +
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
    "Scotts " + url,
    signal,
    2 * 1024 * 1024,
    BodyCheck.enforce("document"),
  );
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. HTTP
 * 429, a 5xx and a 20 s timeout defer the chunk through the shared client
 * (`URG_LANE_REQUEST_RETRY`), and mid-crawl HTTP 403 defers with
 * `SCOTTS_MID_CRAWL_403_COOLDOWN` when `deferHttp403` is enabled, so it keeps
 * its validated pages. */
export function fetchScottsPage(
  url: string,
  options: { deferHttp403?: boolean; proxy?: string } = {},
) {
  const { deferHttp403 = false, proxy = IngestionProxy.stickyFromEnv() } =
    options;
  return Effect.suspend(() => {
    if (
      ![SCOTTS_ROOT, SCOTTS_MAKES].includes(url) &&
      !scottsBrowsePath(url, 1) &&
      !scottsBrowsePath(url, 2)
    )
      return Effect.fail(
        new Error("Destination is outside the finite Scotts browse graph"),
      );
    return fetchProviderBody({
      url,
      receipt: true,
      yard: SCOTTS_YARD.code,
      proxy,
      context: "Scotts " + url,
      redirect: "manual",
      headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
        referer: SCOTTS_ROOT,
        fetchSite: "same-origin",
      }),
      retry: URG_LANE_REQUEST_RETRY,
      read: (response, signal) =>
        readScottsDocument(response, url, signal, deferHttp403),
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new ScottsProviderError({ operation: url, cause }),
    ),
  );
}
