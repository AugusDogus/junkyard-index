import { ingestionValidation } from "./ingestion-validation";
import { Effect } from "effect";
import {
  fetchHeavyTruckPartsPage,
  type HeavyTruckPartsFetchOptions,
} from "./heavytruckparts-client";
import type { ProviderRequestGate } from "./provider-http-client";
import { htpFamilyTarget } from "./heavytruckparts-yard-metadata";
import { CSTRUCK_STORE_REF } from "./cstruck-yard-metadata";
import { ProviderChunkClock } from "./provider-chunk-clock";

export class CstruckProviderError extends Error {
  readonly tag = "CstruckProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `C&S ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory and checkpoint remain preserved. Inspect the source before resuming.`,
      { cause },
    );
  }
}
export const cstruckValidated = <A>(operation: string, run: () => A) =>
  ingestionValidation({
    try: run,
    catch: (cause) => new CstruckProviderError(operation, cause),
  });
const pass: ProviderRequestGate = (request) => request;
export function fetchCstruckPage(
  url: string,
  gate: ProviderRequestGate = pass,
  options?: HeavyTruckPartsFetchOptions,
) {
  const allowed = htpFamilyTarget(url, CSTRUCK_STORE_REF);
  if (!allowed)
    return Effect.fail(
      new CstruckProviderError(
        "destination",
        "URL is outside the exact C&S supplier/store listing and year slice controls",
      ),
    );
  return fetchHeavyTruckPartsPage(
    url,
    gate,
    "C&S",
    "utf-8-fatal",
    undefined,
    options,
  ).pipe(
    ProviderChunkClock.wrapFailure(
      (cause) => new CstruckProviderError(url, cause),
    ),
  );
}
