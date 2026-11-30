import { sharedProviderHostSlot } from "./shared-provider-host";
import { Data, Effect } from "effect";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  fetchProviderResponse,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  pickapartvaPageUrl,
  pickapartvaSearchTarget,
} from "./pickapartva-yard-metadata";

export class PickapartvaProviderError extends Data.TaggedError(
  "PickapartvaProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Pick-A-Part VA ${this.operation}: ${detail}. No advanced checkpoint accepted; previous inventory is preserved. Inspect the native catalog before restarting.`;
  }
}
export function fetchPickapartvaPage(url: string, gate: ProviderRequestGate) {
  return Effect.gen(function* () {
    const target = pickapartvaSearchTarget(url);
    if (pickapartvaPageUrl(url) !== url && target === null)
      return yield* Effect.fail(new Error("Unverified native catalog URL"));
    const response = yield* fetchProviderResponse({
      url,
      yard: target?.id === "ANY" ? undefined : target?.id,
      context: "Pick-A-Part VA " + url,
      redirect: "manual",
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
    });
    if (
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "text/html"
    )
      return yield* Effect.fail(
        new Error("Unexpected native inventory content type"),
      );
    return yield* Effect.tryPromise({
      try: () =>
        readIPullUPullResponseText(
          response,
          "Pick-A-Part VA catalog " + url,
          AbortSignal.timeout(25_000),
          IPULLUPULL_MAX_RESPONSE_BYTES,
          BodyCheck.enforce("document"),
        ),
      catch: (cause) => cause,
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError(
      (cause) => new PickapartvaProviderError({ operation: url, cause }),
    ),
  );
}
