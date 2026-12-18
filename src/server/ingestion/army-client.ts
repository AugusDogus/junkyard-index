import { selectedArmyCatalog } from "./army-ordinary";
import { Data, Effect } from "effect";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ARMY_INVENTORY_URL, ARMY_YARD } from "./army-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class ArmyProviderError extends Data.TaggedError("ArmyProviderError")<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    return (
      "Army " +
      this.operation +
      ": " +
      (this.cause instanceof Error ? this.cause.message : String(this.cause)) +
      ". Reconciliation is blocked and previous inventory is preserved. Inspect the native inventory before retrying the start checkpoint."
    );
  }
}

export function fetchArmyCatalog(gate: ProviderRequestGate) {
  return Effect.gen(function* () {
    const selected = yield* Effect.try(selectedArmyCatalog);
    if (selected)
      return yield* Effect.tryPromise({
        try: selected,
        catch: (cause) => cause,
      });
    return yield* fetchProviderBody({
      url: ARMY_INVENTORY_URL,
      receipt: true,
      yard: ARMY_YARD.code,
      context: "Army complete inventory",
      requestGate: gate,
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
      retry: {
        timeoutMs: 20_000,
        retryLimit: 0,
        retryNetworkErrors: false,
        jitter: false,
      },
      onResponse: (response) => {
        if (response.status === 206 || response.headers.has("content-range"))
          throw new Error(
            "Partial Army response cannot establish completeness",
          );
        if (
          response.redirected ||
          (response.url && response.url !== ARMY_INVENTORY_URL)
        )
          throw new Error(
            "Army inventory redirected away from its verified destination",
          );
      },
      read: async (response, signal) => {
        if (response.status !== 200) {
          const details: string[] = [];
          for (const name of ["server", "cf-mitigated", "cf-ray"]) {
            const value = response.headers.get(name)?.trim();
            if (value) details.push(`${name}=${value}`);
          }
          const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
          throw new Error(
            `Army inventory returned HTTP ${response.status}${suffix}`,
          );
        }
        if (
          response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "text/html"
        )
          throw new Error("Unexpected Army inventory content type");
        return readIPullUPullResponseText(response, "Army inventory", signal);
      },
    });
  }).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new ArmyProviderError({ operation: "catalog request", cause }),
    ),
  );
}
