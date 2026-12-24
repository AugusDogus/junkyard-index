import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Effect } from "effect";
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
import { jimsimportControlPath } from "./jimsimport-parser";
import {
  JIMSIMPORT_YARD,
  JIMSIMPORT_CATALOG,
  JIMSIMPORT_OWNER,
  JIMSIMPORT_MAX_BYTES,
} from "./jimsimport-yard-metadata";

export class JimsimportProviderError extends Error {
  readonly tag = "JimsimportProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Jim's Import ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and resume from the last validated checkpoint.`,
      { cause },
    );
  }
}
/** Pace Jim's Import at 3.5 s/request to match URG's `gapMs` on the shared
 * `urg:aws` ALB lane, since the ingestion container runs without the
 * Vercel-scoped `sharedProviderHostTurn` lease gap. */
export const JIMSIMPORT_REQUEST_GAP_MS = 3_500;
export const JIMSIMPORT_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const jimsimportRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(JIMSIMPORT_REQUEST_GAP_MS))),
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
      provider: "Jim's Import " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: JIMSIMPORT_MID_CRAWL_403_COOLDOWN,
    });
  }
  const expected = "text/html";
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== expected
  ) {
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const failure = new Error(
      `Expected complete owned HTTP200 ${expected} at ${url}; received HTTP${response.status}${diagnostics}`,
    );
    if (cancelError !== null) {
      throw new AggregateError(
        [failure, cancelError],
        failure.message + "; unread body cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Jim's Import " + url,
    signal,
    JIMSIMPORT_MAX_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** No in-place retries: HTTP 429, a 5xx and a 20 s timeout defer the chunk
 * through the shared client (`URG_LANE_REQUEST_RETRY`), and mid-crawl HTTP 403
 * defers with `JIMSIMPORT_MID_CRAWL_403_COOLDOWN` when `deferHttp403` is
 * enabled, so it keeps its validated pages. Callers pace it with
 * `jimsimportRequestGate` outside the shared host turn, so the gate does not
 * hold the lane. */
export function readJimsimportPage(
  url: string,
  options: { deferHttp403?: boolean; proxy?: string } = {},
) {
  const { deferHttp403 = false, proxy = IngestionProxy.stickyFromEnv() } =
    options;
  return Effect.suspend(() => {
    if (
      url !== JIMSIMPORT_OWNER &&
      url !== JIMSIMPORT_CATALOG &&
      ((jimsimportControlPath(url, 1) === null &&
        jimsimportControlPath(url, 2) === null) ||
        URL.parse(url)?.href !== url)
    )
      return Effect.fail(
        new JimsimportProviderError(
          "destination",
          "URL is outside the verified native inventory controls",
        ),
      );
    return fetchProviderBody({
      url,
      receipt: true,
      yard: JIMSIMPORT_YARD.code,
      proxy,
      context: "Jim's Import " + url,
      redirect: "manual",
      headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
        referer: JIMSIMPORT_OWNER,
        fetchSite: "same-origin",
      }),
      retry: URG_LANE_REQUEST_RETRY,
      read: (response, signal) => document(response, url, signal, deferHttp403),
    }).pipe(
      Effect.mapError((cause) =>
        ProviderChunkClock.isDeferral(cause)
          ? cause
          : new JimsimportProviderError("request/body " + url, cause),
      ),
    );
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? new JimsimportProviderError("shared host " + url, cause)
        : cause,
    ),
  );
}
