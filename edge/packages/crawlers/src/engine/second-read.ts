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

/** Buyer-shown fields only (excludes row order, internal IDs, `daysInYard`, signed photo URLs). */
export interface ComparableVehicleView {
  readonly identityKey: string;
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly row: string | null;
  readonly section: string | null;
  readonly space: string | null;
  readonly availableDate: string | null;
  readonly engine: string | null;
  readonly trim: string | null;
  readonly transmission: string | null;
}

export type ComparableVehicleField = Exclude<keyof ComparableVehicleView, "identityKey">;

const COMPARABLE_FIELDS: readonly ComparableVehicleField[] = [
  "vin",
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
];

export interface SecondReadFieldMutation {
  readonly identityKey: string;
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
    readonly removedKeys: readonly string[];
    readonly addedKeys: readonly string[];
    readonly changedKeys: readonly string[];
    readonly fieldMutations: readonly SecondReadFieldMutation[];
    readonly tolerance: number;
    readonly detail: string;
  };
}>;

export const SecondReadComparisonResult = Data.taggedEnum<SecondReadComparisonResult>();

export function toComparableVehicleView(
  vehicle: CensusVehicle,
  identityKey: string = vehicle.vin,
): ComparableVehicleView {
  return {
    identityKey,
    vin: vehicle.vin,
    year: vehicle.year,
    make: vehicle.make,
    model: vehicle.model,
    color: vehicle.color,
    stockNumber: vehicle.stockNumber,
    row: vehicle.row,
    section: vehicle.section,
    space: vehicle.space,
    availableDate: vehicle.availableDate,
    engine: vehicle.engine,
    trim: vehicle.trim,
    transmission: vehicle.transmission,
  };
}

function normalizeComparable(value: string | number | null): string | number | null {
  return value === null || Number.isInteger(value) ? value : String(value).trim();
}

export const SecondRead = {
  deriveMode(
    pagination: PaginationStructure,
    observation: YardPaginationObservation,
  ): SecondReadMode {
    if (pagination.kind === "none") {
      const reason = pagination.reason.trim();

      return reason.length === 0 ? SecondReadMode.FullYard() : SecondReadMode.None({ reason });
    }

    if (pagination.kind === "single-response") {
      return pagination.verifiesCompleteTotal &&
        !observation.truncated &&
        observation.listingPageCount === 1 &&
        observation.claimedTotal !== null &&
        observation.claimedTotal === observation.observedCount
        ? SecondReadMode.None({
            reason:
              "Yard arrived whole in one complete response with verified claimed total matching observed count.",
          })
        : SecondReadMode.FullYard();
    }

    return pagination.closingScope === "bookends"
      ? SecondReadMode.Bookends()
      : SecondReadMode.FullYard();
  },

  toleranceFor(referenceCount: number): number {
    return Math.max(
      ENGINE_LIMITS.secondReadMinTolerance,
      Math.floor(referenceCount * ENGINE_LIMITS.secondReadToleranceRatio),
    );
  },

  claimedTotalDisagreement(observedCount: number, claimedTotal: number | null): string | null {
    if (claimedTotal === null) return null;

    const delta = Math.abs(observedCount - claimedTotal);
    const tolerance = SecondRead.toleranceFor(claimedTotal);

    return delta <= tolerance
      ? null
      : `Observed ${observedCount} vehicles against claimed total ${claimedTotal} (delta ${delta} exceeds tolerance ${tolerance}).`;
  },

  compare(
    opening: readonly ComparableVehicleView[],
    closing: readonly ComparableVehicleView[],
  ): SecondReadComparisonResult {
    const openingByKey = new Map(opening.map((v) => [v.identityKey, v]));
    const closingByKey = new Map(closing.map((v) => [v.identityKey, v]));
    const removedKeys: string[] = [];
    const addedKeys: string[] = [];
    const changedKeys: string[] = [];
    const fieldMutations: SecondReadFieldMutation[] = [];

    for (const [identityKey, openView] of openingByKey) {
      const closeView = closingByKey.get(identityKey);

      if (closeView === undefined) {
        removedKeys.push(identityKey);
        continue;
      }

      let vehicleChanged = false;

      for (const field of COMPARABLE_FIELDS) {
        if (normalizeComparable(openView[field]) !== normalizeComparable(closeView[field])) {
          vehicleChanged = true;
          fieldMutations.push({
            identityKey,
            field,
            openingValue: openView[field],
            closingValue: closeView[field],
          });
        }
      }

      if (vehicleChanged) changedKeys.push(identityKey);
    }

    for (const identityKey of closingByKey.keys()) {
      if (!openingByKey.has(identityKey)) addedKeys.push(identityKey);
    }

    const tolerance = SecondRead.toleranceFor(openingByKey.size);
    const turnover = removedKeys.length + addedKeys.length + changedKeys.length;

    if (turnover <= tolerance) {
      return SecondReadComparisonResult.Passed({
        openingCount: openingByKey.size,
        closingCount: closingByKey.size,
        removed: removedKeys.length,
        added: addedKeys.length,
        changed: changedKeys.length,
        tolerance,
        fieldMutations,
      });
    }

    return SecondReadComparisonResult.Drifted({
      openingCount: openingByKey.size,
      closingCount: closingByKey.size,
      removedKeys,
      addedKeys,
      changedKeys,
      fieldMutations,
      tolerance,
      detail: `Closing census turnover (${turnover} = ${removedKeys.length} removed + ${addedKeys.length} added + ${changedKeys.length} changed) exceeded tolerance ${tolerance}.`,
    });
  },

  publishBookendClosing(
    openingEntries: readonly StagedVehicleEntry[],
    closingEntries: readonly StagedVehicleEntry[],
    bookendPageKeys: ReadonlySet<string>,
  ): readonly StagedVehicleEntry[] {
    const merged: StagedVehicleEntry[] = [];
    const seenVins = new Set<string>();

    for (const entry of closingEntries) {
      if (seenVins.has(entry.vehicle.vin)) continue;
      seenVins.add(entry.vehicle.vin);
      merged.push(entry);
    }

    for (const entry of openingEntries) {
      if (bookendPageKeys.has(entry.pageKey) || seenVins.has(entry.vehicle.vin)) continue;
      seenVins.add(entry.vehicle.vin);
      merged.push(entry);
    }

    return merged;
  },
} as const;
