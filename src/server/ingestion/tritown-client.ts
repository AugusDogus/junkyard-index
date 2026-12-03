import { tritownPagePath } from "./tritown-target";
import { ingestionValidation } from "./ingestion-validation";
import { createHash } from "node:crypto";
import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { parseTritownContext, parseTritownPage } from "./tritown-parser";
import {
  fetchObservedProviderDocument,
  verifiedProviderUtf8,
} from "./ordinary-provider-receipts";
import { TRITOWN_ORIGIN, TRITOWN_YARD } from "./tritown-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class TritownProviderError extends Data.TaggedError(
  "TritownProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return (
      "TriTown " +
      this.operation +
      ": " +
      (this.cause instanceof Error ? this.cause.message : String(this.cause)) +
      ". No advanced checkpoint accepted; retain prior inventory and inspect the native source before retrying."
    );
  }
}

function read(
  path: string,
  operation: string,
  mime: string,
  gate: ProviderRequestGate,
) {
  const url = TRITOWN_ORIGIN + path;
  return Effect.gen(function* () {
    return yield* fetchProviderBody({
      url,
      context: "TriTown " + operation,
      requestGate: gate,
      dispatch: (target, init) =>
        fetchObservedProviderDocument(target, init, TRITOWN_YARD.code),
      retry: { timeoutMs: 20_000, retryLimit: 0, retryNetworkErrors: false },
      onResponse: (response) => {
        if (
          response.status !== 200 ||
          response.headers.has("content-range") ||
          (response.url && response.url !== url) ||
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== mime
        )
          throw new Error(
            "Expected complete HTTP 200 " +
              mime +
              " from the verified endpoint, received " +
              response.status,
          );
      },
      read: (response, signal) =>
        readIPullUPullResponseText(
          response,
          "TriTown " + operation,
          signal,
          undefined,
          undefined,
          verifiedProviderUtf8(response),
        ),
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new TritownProviderError({ operation, cause }),
    ),
  );
}

export function fetchTritownContext(gate: ProviderRequestGate) {
  return read("/cars/", "yard directory", "text/html", gate).pipe(
    Effect.flatMap((raw) =>
      ingestionValidation({
        try: () => parseTritownContext(raw),
        catch: (cause) =>
          new TritownProviderError({
            operation: "current yard ownership",
            cause,
          }),
      }),
    ),
  );
}

export function fetchTritownPage(
  page: number,
  nonce: string,
  gate: ProviderRequestGate,
) {
  const path = tritownPagePath(page, nonce);
  return read(path, "catalog page " + page, "application/json", gate).pipe(
    Effect.flatMap((raw) =>
      ingestionValidation({
        try: () => ({
          ...parseTritownPage(raw, page),
          hash: createHash("sha256").update(raw).digest("hex"),
        }),
        catch: (cause) =>
          new TritownProviderError({ operation: "native page " + page, cause }),
      }),
    ),
  );
}
