import { sharedProviderHostSlot } from "./shared-provider-host";
import { Data, Effect } from "effect";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  MIDWAY_ORIGIN,
  midwayInventoryUrl,
  midwayMakeInventoryUrl,
  type MidwayInventoryCode,
  type MidwayYardCode,
} from "./midway-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class MidwayProviderError extends Data.TaggedError(
  "MidwayProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Midway ${this.operation}: ${detail}. No advanced checkpoint accepted; previous inventory is preserved. Inspect the native source before retrying.`;
  }
}

function page(url: string, gate: ProviderRequestGate, yard?: MidwayYardCode) {
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      yard,
      context: "Midway " + url,
      requestGate: gate,
      retry: { timeoutMs: 25_000, retryLimit: 0, retryNetworkErrors: false },
      onResponse: (result) => {
        if (
          result.status !== 200 ||
          result.headers.has("content-range") ||
          result.redirected ||
          (result.url && result.url !== url)
        )
          throw new Error(
            `Expected complete unredirected HTTP 200, received ${result.status}`,
          );
      },
      read: async (response, signal) => {
        if (
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "text/html"
        )
          throw new Error("Unexpected inventory content type");
        return readIPullUPullResponseText(
          response,
          "Midway inventory " + url,
          signal,
          IPULLUPULL_MAX_RESPONSE_BYTES,
          BodyCheck.enforce("document"),
        );
      },
    });
  }).pipe(
    sharedProviderHostSlot(url),
    ProviderChunkClock.wrapFailure(
      (cause) => new MidwayProviderError({ operation: url, cause }),
    ),
  );
}
export const fetchMidwayHome = (gate: ProviderRequestGate) =>
  page(MIDWAY_ORIGIN + "/", gate);
export const fetchMidwayCatalog = (
  code: MidwayYardCode,
  gate: ProviderRequestGate,
) => page(midwayInventoryUrl(code), gate, code);
export const fetchMidwayMakeCatalog = (
  code: MidwayInventoryCode,
  make: string,
  gate: ProviderRequestGate,
) => page(midwayMakeInventoryUrl(code, make), gate, code);
