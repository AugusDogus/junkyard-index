import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Data, Effect } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { fetchProviderBody } from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
  type DeferralCooldown,
} from "./provider-chunk-clock";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  AVIATION_YARD,
  AVIATION_CONTACT,
  AVIATION_MAKES,
  AVIATION_PARTS,
  AVIATION_ROOT,
  aviationBrowsePath,
} from "./aviation-yard-metadata";

export class AviationProviderError extends Data.TaggedError(
  "AviationProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Aviation ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

/** Pace Aviation at 3.5 s/request to match URG's `gapMs` on the shared
 * `urg:aws` ALB lane (like Calton), since the ingestion container runs without
 * the Vercel-scoped `sharedProviderHostTurn` lease gap. */
export const AVIATION_REQUEST_GAP_MS = 3_500;
export const AVIATION_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;

async function readAviationDocument(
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
      provider: "Aviation " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: AVIATION_MID_CRAWL_403_COOLDOWN,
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
    const failure = new Error(
      `Expected complete unredirected Aviation HTTP200 text/html, received ${response.status}${diagnostics}`,
    );
    if (cancelError !== null) {
      throw new AggregateError(
        [failure, cancelError],
        failure.message + "; unread body cancellation failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Aviation " + url,
    signal,
    IPULLUPULL_MAX_RESPONSE_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. A
 * timeout, 5xx or HTTP 429 defers through the shared client, and mid-crawl
 * HTTP 403 defers with `AVIATION_MID_CRAWL_403_COOLDOWN` when `deferHttp403`
 * is enabled, so the chunk keeps its validated pages and a later chunk retries
 * this one. */
export function fetchAviationPage(
  url: string,
  options: { deferHttp403?: boolean; proxy?: string } = {},
) {
  const { deferHttp403 = false, proxy = IngestionProxy.stickyFromEnv() } =
    options;
  return Effect.gen(function* () {
    if (
      ![
        AVIATION_ROOT,
        AVIATION_CONTACT,
        AVIATION_PARTS,
        AVIATION_MAKES,
      ].includes(url) &&
      !aviationBrowsePath(url, 1) &&
      !aviationBrowsePath(url, 2)
    )
      return yield* Effect.fail(
        new Error("Destination is outside the finite Aviation browse graph"),
      );
    return yield* fetchProviderBody({
      url,
      receipt: true,
      yard: AVIATION_YARD.code,
      proxy,
      context: "Aviation " + url,
      method: "GET",
      redirect: "manual",
      headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
        referer: AVIATION_ROOT,
        fetchSite: "same-origin",
      }),
      retry: URG_LANE_REQUEST_RETRY,
      read: (response, signal) =>
        readAviationDocument(response, url, signal, deferHttp403),
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new AviationProviderError({ operation: url, cause }),
    ),
  );
}
