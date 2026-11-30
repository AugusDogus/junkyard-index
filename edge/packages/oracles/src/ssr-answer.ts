import { isDeepStrictEqual } from "node:util";
import type { ObservedPage } from "./shadow-observation-page.ts";

export function compareSsrAnswer(
  page: typeof ObservedPage.Type,
  stable: boolean,
  result:
    | {
        candidatePageVins: readonly string[];
        candidateCount: number;
        currentEligibilityAgrees: boolean;
      }
    | undefined,
) {
  const exactCount = page.countPrecision === "exact";

  const oldIds = new Set(page.orderedVins),
    newIds = new Set(result?.candidatePageVins);

  const status =
    !stable || !result
      ? "candidate-unverified"
      : !result.currentEligibilityAgrees
        ? "independent-roster-difference"
        : !isDeepStrictEqual(page.orderedVins, result.candidatePageVins) ||
            (exactCount && page.total !== result.candidateCount)
          ? "unexplained-difference"
          : "observed-page-matches";

  return {
    status,
    exactCount,
    returned: page.orderedVins.length,
    wholeQuery:
      status === "observed-page-matches" &&
      exactCount &&
      page.effectivePage === 0 &&
      page.total === page.orderedVins.length,
    missingFromCandidatePage: result ? page.orderedVins.filter((vin) => !newIds.has(vin)) : null,
    extraOnCandidatePage: result
      ? result.candidatePageVins.filter((vin) => !oldIds.has(vin))
      : null,
    orderingOnly:
      !!result &&
      status === "unexplained-difference" &&
      newIds.size === oldIds.size &&
      [...newIds].every((v) => oldIds.has(v)) &&
      (!exactCount || page.total === result.candidateCount),
  };
}
