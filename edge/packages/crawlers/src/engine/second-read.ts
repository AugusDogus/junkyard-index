import { Data } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import type { StagedVehicleEntry } from "./progress.ts";
import type { CensusVehicle, PaginationStructure } from "./public.ts";

export type SecondReadMode = Data.TaggedEnum<{
  readonly FullYard: {};
  readonly Bookends: {};
  readonly None: { readonly reason: string };
}>;

export const SecondReadMode = Data.taggedEnum<SecondReadMode>();

export interface YardPaginationObservation {
  readonly listingPageCount: number;
  readonly observedCount: number;
  readonly claimedTotal: number | null;
  readonly truncated: boolean;
}

const COMPARABLE_FIELDS = [
  "year",
  "make",
  "model",
  "color",
  "stockNumber",
  "row",
  "section",
  "space",
  "availableDate",
  "engine",
  "trim",
  "transmission",
] as const;

export type ComparableVehicleField = (typeof COMPARABLE_FIELDS)[number];

/** Buyer-shown fields only (excludes row order, internal IDs, `daysInYard`, signed photo URLs). */
export type ComparableVehicleView = {
  readonly vin: string;
} & { readonly [K in ComparableVehicleField]: string | number | null };

export interface SecondReadFieldMutation {
  readonly vin: string;
  readonly field: ComparableVehicleField;
  readonly openingValue: string | number | null;
  readonly closingValue: string | number | null;
}

export type SecondReadComparisonResult = Data.TaggedEnum<{
  readonly Passed: {
    readonly openingCount: number;
    readonly closingCount: number;
    readonly removed: number;
    readonly added: number;
    readonly changed: number;
    readonly tolerance: number;
    readonly fieldMutations: readonly SecondReadFieldMutation[];
  };
  readonly Drifted: {
    readonly openingCount: number;
    readonly closingCount: number;
    readonly removedVins: readonly string[];
    readonly addedVins: readonly string[];
    readonly changedVins: readonly string[];
    readonly fieldMutations: readonly SecondReadFieldMutation[];
    readonly tolerance: number;
    readonly detail: string;
  };
}>;

export const SecondReadComparisonResult = Data.taggedEnum<SecondReadComparisonResult>();

export function toComparableVehicleView(v: CensusVehicle): ComparableVehicleView {
  return {
    vin: v.vin.trim().toUpperCase(),
    year: v.year,
    make: v.make,
    model: v.model,
    color: v.color,
    stockNumber: v.stockNumber,
    row: v.row,
    section: v.section,
    space: v.space,
    availableDate: v.availableDate,
    engine: v.engine,
    trim: v.trim,
    transmission: v.transmission,
  };
}

const normVal = (v: string | number | null): string | number | null =>
  v === null || Number.isInteger(v) ? v : String(v).trim();

export const SecondRead = {
  deriveMode(pagination: PaginationStructure, obs: YardPaginationObservation): SecondReadMode {
    if (pagination.kind === "none") {
      const reason = pagination.reason.trim();

      return reason.length === 0 ? SecondReadMode.FullYard() : SecondReadMode.None({ reason });
    }

    if (pagination.kind === "single-response") {
      return pagination.verifiesCompleteTotal &&
        !obs.truncated &&
        obs.listingPageCount === 1 &&
        obs.claimedTotal !== null &&
        obs.claimedTotal === obs.observedCount
        ? SecondReadMode.None({
            reason: "Yard arrived whole in one complete response matching claimed total.",
          })
        : SecondReadMode.FullYard();
    }

    return pagination.closingScope === "bookends"
      ? SecondReadMode.Bookends()
      : SecondReadMode.FullYard();
  },

  toleranceFor: (refCount: number): number =>
    Math.max(
      ENGINE_LIMITS.secondReadMinTolerance,
      Math.floor(refCount * ENGINE_LIMITS.secondReadToleranceRatio),
    ),

  claimedTotalDisagreement(observed: number, claimed: number | null): string | null {
    if (claimed === null) return null;
    const delta = Math.abs(observed - claimed);
    const tol = SecondRead.toleranceFor(claimed);

    return delta <= tol
      ? null
      : `Observed ${observed} unique vehicles against claimed total ${claimed} (delta ${delta} > tolerance ${tol}).`;
  },

  /** Compares opening and closing views keyed by canonical VIN (never repeatable `identityKey`). */
  compare(
    opening: readonly ComparableVehicleView[],
    closing: readonly ComparableVehicleView[],
  ): SecondReadComparisonResult {
    const openMap = new Map(opening.map((v) => [v.vin.trim().toUpperCase(), v]));
    const closeMap = new Map(closing.map((v) => [v.vin.trim().toUpperCase(), v]));
    const removedVins: string[] = [];
    const addedVins: string[] = [];
    const changedVins: string[] = [];
    const fieldMutations: SecondReadFieldMutation[] = [];

    for (const [vin, ov] of openMap) {
      const cv = closeMap.get(vin);

      if (cv === undefined) {
        removedVins.push(vin);
        continue;
      }

      let changed = false;

      for (const field of COMPARABLE_FIELDS) {
        if (normVal(ov[field]) !== normVal(cv[field])) {
          changed = true;
          fieldMutations.push({ vin, field, openingValue: ov[field], closingValue: cv[field] });
        }
      }

      if (changed) changedVins.push(vin);
    }

    for (const vin of closeMap.keys()) {
      if (!openMap.has(vin)) addedVins.push(vin);
    }

    const tolerance = SecondRead.toleranceFor(openMap.size);
    const turnover = removedVins.length + addedVins.length + changedVins.length;

    return turnover <= tolerance
      ? SecondReadComparisonResult.Passed({
          openingCount: openMap.size,
          closingCount: closeMap.size,
          removed: removedVins.length,
          added: addedVins.length,
          changed: changedVins.length,
          tolerance,
          fieldMutations,
        })
      : SecondReadComparisonResult.Drifted({
          openingCount: openMap.size,
          closingCount: closeMap.size,
          removedVins,
          addedVins,
          changedVins,
          fieldMutations,
          tolerance,
          detail: `Closing turnover (${turnover} = ${removedVins.length} removed + ${addedVins.length} added + ${changedVins.length} changed) > tolerance ${tolerance}.`,
        });
  },

  publishBookendClosing(
    opening: readonly StagedVehicleEntry[],
    closing: readonly StagedVehicleEntry[],
    bookendKeys: ReadonlySet<string>,
    hasUnreadMiddlePages = false,
  ): readonly StagedVehicleEntry[] {
    const merged: StagedVehicleEntry[] = [];
    const seen = new Set<string>();

    for (const e of closing) {
      const vin = e.vehicle.vin.toUpperCase();

      if (seen.has(vin)) continue;
      seen.add(vin);
      merged.push(e);
    }

    for (const e of opening) {
      const vin = e.vehicle.vin.toUpperCase();

      if ((!hasUnreadMiddlePages && bookendKeys.has(e.pageKey)) || seen.has(vin)) continue;
      seen.add(vin);
      merged.push(e);
    }

    return merged;
  },
} as const;
