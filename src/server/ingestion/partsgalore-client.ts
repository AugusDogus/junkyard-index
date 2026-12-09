import { selectedPartsGaloreCatalog } from "./partsgalore-recovery";
import { Data, Effect } from "effect";
import { hasHttpPaginationLink } from "./provider-http-pagination";
import {
  fetchProviderText,
  type ProviderRequestGate,
} from "./provider-http-client";
import {
  PARTSGALORE_INVENTORY_URL,
  PARTSGALORE_YARD,
} from "./partsgalore-yard-metadata";
import { parsePartsGaloreCatalog } from "./partsgalore-parser";
import { ProviderChunkClock } from "./provider-chunk-clock";

export { PARTSGALORE_INVENTORY_URL } from "./partsgalore-yard-metadata";

export class PartsGaloreProviderError extends Data.TaggedError(
  "PartsGaloreProviderError",
)<{
  cause: unknown;
}> {
  override get message() {
    return `Parts Galore catalog: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

/** /content/js/inventory-search.js only hides/shows existing #alldata rows.
 * Fetch the unfiltered HTML once. Its old.lndo.site canonical is not a data URL.
 */
export function fetchPartsGaloreCatalog(requestGate?: ProviderRequestGate) {
  const ordinary = () =>
    fetchProviderText({
      url: PARTSGALORE_INVENTORY_URL,
      receipt: true,
      yard: PARTSGALORE_YARD.code,
      context: "Parts Galore inventory",
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
      requestGate,
      retry: {
        timeoutMs: 20_000,
        retryLimit: 2,
        retryNetworkErrors: false,
        jitter: false,
      },
      onResponse: (response) => {
        if (
          response.status === 206 ||
          response.headers.has("content-range") ||
          hasHttpPaginationLink(response.headers)
        )
          throw new Error(
            "Parts Galore returned partial inventory; inspect the public endpoint's pagination before retrying",
          );
        if (
          response.url &&
          new URL(response.url).origin !== "https://parts-galore.com"
        )
          throw new Error(
            "Parts Galore redirected outside its verified public origin; inspect the inventory URL before retrying",
          );
      },
    });
  return Effect.gen(function* () {
    const recover = yield* Effect.try({
      try: selectedPartsGaloreCatalog,
      catch: (cause) => cause,
    });
    if (recover)
      return yield* Effect.tryPromise({
        try: recover,
        catch: (cause) => cause,
      });
    return yield* ordinary();
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new PartsGaloreProviderError({ cause }),
    ),
    Effect.flatMap(parsePartsGaloreCatalog),
  );
}
