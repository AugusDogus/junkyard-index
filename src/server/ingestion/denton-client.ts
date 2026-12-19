import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Effect } from "effect";
import { z } from "zod";
import { fetchCrawlDocument } from "./crawl-traffic";
import { DentonError, dentonOwnedUrl } from "./denton-html";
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
import {
  DENTON_ARRIVALS,
  DENTON_MAKES,
  DENTON_YARD,
} from "./denton-yard-metadata";

export const DENTON_ABOUT = "https://dentonauto.com/about-us/";
export const DENTON_CONTACT = "https://dentonauto.com/contact/";
export const DENTON_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const DENTON_REQUEST_TIMEOUT_MS = 20_000;
/** Pace Denton at 3.5 s/request to match URG's `gapMs` (like Calton and Pratt),
 * since the ingestion container runs without the Vercel-scoped
 * `sharedProviderHostTurn` lease gap. */
export const DENTON_REQUEST_GAP_MS = 3_500;
export const DENTON_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
} as const satisfies DeferralCooldown;
export const DentonResponseSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("document"), url: z.string(), body: z.string() })
    .strict(),
  z
    .object({
      kind: z.literal("redirect"),
      url: z.string(),
      target: z.string(),
      body: z.string(),
    })
    .strict(),
]);
export type DentonResponse = z.infer<typeof DentonResponseSchema>;

export function dentonRequestUrl(raw: string) {
  const url = dentonOwnedUrl(raw);
  return url?.href === raw &&
    ([DENTON_ABOUT, DENTON_CONTACT, DENTON_MAKES, DENTON_ARRIVALS].includes(
      raw,
    ) ||
      /^\/used-parts\/[^/]+(?:\/[^/]+)?\/?$/.test(url.pathname))
    ? url
    : null;
}
export function dentonSlashRedirect(from: string, to: string) {
  return (
    dentonRequestUrl(from) !== null && !from.endsWith("/") && to === from + "/"
  );
}
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const dentonRequestGate: ProviderRequestGate = (paced) =>
  serial.withPermits(1)(
    paced.pipe(Effect.ensuring(Effect.sleep(DENTON_REQUEST_GAP_MS))),
  );

async function readDentonDocument(
  response: Response,
  url: string,
  signal: AbortSignal,
  deferHttp403 = false,
): Promise<DentonResponse> {
  if (response.status === 403 && deferHttp403) {
    const { diagnostics } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    throw new ProviderNotReadyDeferred({
      provider: "Denton " + url,
      detail: `HTTP 403 mid-crawl rate limit or temporary refusal${diagnostics}; backing off before resuming the last validated checkpoint.`,
      cooldown: DENTON_MID_CRAWL_403_COOLDOWN,
    });
  }
  const target = response.headers.get("location");
  const redirect =
    response.status === 301 &&
    target !== null &&
    dentonSlashRedirect(url, target);
  if (
    (!redirect && response.status !== 200) ||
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
      `Expected owned complete HTTP 200 HTML or exact native slash HTTP 301 at ${url}; received HTTP ${response.status}${diagnostics}`,
    );
    if (cancelError !== null) {
      throw new AggregateError(
        [failure, cancelError],
        failure.message + "; unread body cancellation failed",
      );
    }
    throw failure;
  }
  const body =
    response.body === null &&
    redirect &&
    response.headers.get("content-length") === "0"
      ? ""
      : await readIPullUPullResponseText(
          response,
          "Denton " + url,
          signal,
          DENTON_MAX_BODY_BYTES,
          // A native slash redirect's body is not the document it points to.
          BodyCheck.enforce(redirect ? "text" : "document"),
        );
  return redirect && target !== null
    ? { kind: "redirect", url, target, body }
    : { kind: "document", url, body };
}

/** Exactly one physical GET and bounded body, with no in-place retry or hidden
 * redirect. HTTP 429, a 5xx and a 20 s timeout defer the chunk through the
 * shared client (`URG_LANE_REQUEST_RETRY`), and mid-crawl HTTP 403 defers with
 * `DENTON_MID_CRAWL_403_COOLDOWN` when `deferHttp403` is enabled, so it keeps
 * its validated pages. Callers pace it with `dentonRequestGate` outside the
 * shared host turn, so the gate does not hold the lane. */
export function readDentonPage(
  url: string,
  options: { deferHttp403?: boolean } = {},
) {
  const { deferHttp403 = false } = options;
  return Effect.suspend(() => {
    if (!dentonRequestUrl(url))
      return Effect.fail(
        DentonError.create(
          "request destination",
          "URL is outside the owned catalog: " + url,
        ),
      );
    const lifetime = new AbortController();
    return fetchProviderBody({
      url,
      yard: DENTON_YARD.code,
      context: "Denton " + url,
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
      retry: {
        ...URG_LANE_REQUEST_RETRY,
        timeoutMs: DENTON_REQUEST_TIMEOUT_MS,
      },
      dispatch: (target, init, yard) =>
        fetchCrawlDocument(
          target,
          {
            ...init,
            signal: init.signal
              ? AbortSignal.any([lifetime.signal, init.signal])
              : lifetime.signal,
          },
          yard,
        ),
      read: (response, signal) =>
        readDentonDocument(response, url, signal, deferHttp403),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lifetime.abort();
        }),
      ),
      Effect.mapError((cause) =>
        ProviderChunkClock.isDeferral(cause)
          ? cause
          : carryRejection(
              cause,
              DentonError.create(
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
        ? DentonError.create("shared host " + url, cause.message)
        : cause,
    ),
  );
}
