import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect } from "effect";
import {
  fetchHeavyTruckPartsPage,
  type HeavyTruckPartsFetchOptions,
} from "./heavytruckparts-client";
import { type ProviderRequestGate } from "./provider-http-client";
import { htpFamilyTarget } from "./heavytruckparts-yard-metadata";
import { DUTCHERS_SCOPE, DUTCHERS_STORE_REF } from "./dutchers-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class DutchersProviderError extends Data.TaggedError(
  "DutchersProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Dutcher ${this.operation}: ${detail}. Previous inventory and checkpoint remain preserved. Inspect the source before another request.`;
  }
}
export const dutchersValidated = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new DutchersProviderError({ operation, cause }),
  });
export function fetchDutchersPage(
  url: string,
  gate: ProviderRequestGate,
  options?: HeavyTruckPartsFetchOptions,
) {
  if (url !== DUTCHERS_SCOPE && !htpFamilyTarget(url, DUTCHERS_STORE_REF))
    return Effect.fail(
      new DutchersProviderError({
        operation: url,
        cause: "URL is outside the exact Dutcher owner/store controls",
      }),
    );
  return fetchHeavyTruckPartsPage(
    url,
    gate,
    "Dutcher",
    "utf-8-fatal",
    undefined,
    options,
  ).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new DutchersProviderError({ operation: url, cause }),
    ),
  );
}
