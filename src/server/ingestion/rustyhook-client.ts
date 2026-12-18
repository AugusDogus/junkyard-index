import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { isRustyhookDonorUrl, rustyhookListingPage } from "./rustyhook-parser";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";

const RUSTYHOOK_MID_CRAWL_403_COOLDOWN = {
  delayMs: 10 * 60_000,
  doubling: false,
  limitMs: 60 * 60_000,
} as const;

export class RustyhookProviderError extends Data.TaggedError(
  "RustyhookProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Rusty Hook Pittsburgh ${this.operation}: ${detail}. No advanced checkpoint is accepted; previous inventory is preserved. Inspect the native source and retain the last validated checkpoint.`;
  }
}
export function fetchRustyhookPage(
  url: string,
  gate: ProviderRequestGate,
  deferHttp403 = false,
) {
  if (rustyhookListingPage(url) === null && !isRustyhookDonorUrl(url))
    return Effect.fail(
      new RustyhookProviderError({
        operation: "destination",
        cause: "URL is outside the bounded Pittsburgh donor catalog",
      }),
    );
  return gate(
    Effect.suspend(() => {
      return Effect.gen(function* () {
        return yield* fetchProviderBody({
          url,
          context: "Rusty Hook Pittsburgh " + url,
          headers: { Accept: "text/html" },
          redirect: "manual",
          retry: {
            timeoutMs: 25_000,
            retryLimit: 0,
            retryNetworkErrors: false,
          },
          onResponse: (result) => {
            if (result.status === 403 && deferHttp403) return;
            if (
              result.status !== 200 ||
              result.redirected ||
              result.headers.has("content-range") ||
              (result.url && result.url !== url) ||
              result.headers
                .get("content-type")
                ?.split(";")[0]
                ?.trim()
                .toLowerCase() !== "text/html"
            )
              throw new Error(
                `Expected complete, unredirected HTTP 200 HTML from ${url}, received ${result.status}`,
              );
          },
          read: async (response, signal) => {
            if (response.status === 403 && deferHttp403) {
              await response.body?.cancel();
              throw new ProviderNotReadyDeferred({
                provider: "Rusty Hook Pittsburgh " + url,
                detail:
                  "HTTP 403 mid-crawl refusal; backing off before resuming the last validated checkpoint.",
                cooldown: RUSTYHOOK_MID_CRAWL_403_COOLDOWN,
              });
            }
            return readIPullUPullResponseText(
              response,
              "Rusty Hook Pittsburgh " + url,
              signal,
            );
          },
        });
      });
    }),
  ).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new RustyhookProviderError({ operation: url, cause }),
    ),
  );
}
