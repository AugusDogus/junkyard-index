import { Data } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import type { CensusVehicle, PaginationStructure } from "./public.ts";

// ============================================================================
// 1. Derived Second-Read Strategy
// ============================================================================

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

// ============================================================================
// 2. Buyer-Shown Comparable View & Turnover Comparison
// ============================================================================

/**
 * Buyer-shown fields only. Explicitly excludes row order, internal IDs,
 * `daysInYard`, and signed/ephemeral photo or destination URLs.
 */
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
    /** Closing views for changed surviving identities so the engine keeps closing values. */
    readonly closingOverrides: ReadonlyMap<string, ComparableVehicleView>;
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

function normalizeComparableText(value: string | number | null): string | number | null {
  if (value === null) return null;

  if (Number.isInteger(value)) return value;

  return String(value).trim();
}

export const SecondRead = {
  /**
   * Derives whether a yard needs a closing second read from its pagination
   * structure and opening observation instead of arbitrary per-source flags:
   * - Single complete response with verified claimed total matching observed rows
   *   (e.g. `strickerauto` 50 MiB HTML): `None` (no second read needed).
   * - Paged list: `Bookends` or `FullYard` matching pagination scope.
   * - 20k+ dynamic API (`kind: "none"`): `None` with written reason.
   */
  deriveMode(
    pagination: PaginationStructure,
    observation: YardPaginationObservation,
  ): SecondReadMode {
    if (pagination.kind === "none") {
      const reason = pagination.reason.trim();

      if (reason.length === 0) {
        return SecondReadMode.FullYard();
      }

      return SecondReadMode.None({ reason });
    }

    if (pagination.kind === "single-response") {
      const verifiedSingleResponse =
        pagination.verifiesCompleteTotal &&
        !observation.truncated &&
        observation.listingPageCount === 1 &&
        observation.claimedTotal !== null &&
        observation.claimedTotal === observation.observedCount;

      if (verifiedSingleResponse) {
        return SecondReadMode.None({
          reason:
            "Yard arrived whole in one complete response with verified claimed total matching observed count.",
        });
      }

      return SecondReadMode.FullYard();
    }

    return pagination.closingScope === "bookends"
      ? SecondReadMode.Bookends()
      : SecondReadMode.FullYard();
  },

  toleranceFor(openingCount: number): number {
    return Math.max(
      ENGINE_LIMITS.secondReadMinTolerance,
      Math.floor(openingCount * ENGINE_LIMITS.secondReadToleranceRatio),
    );
  },

  /**
   * Compares opening and closing views independently of row order, internal IDs,
   * `daysInYard`, and signed photo URLs.
   *
   * Changed surviving vehicles count as turnover inside the same tolerance:
   * `added + removed + changed <= max(3, floor(openingCount * 0.01))`.
   * When within tolerance, the engine keeps the closing values for changed cars
   * instead of holding the whole yard because one vehicle moved rows.
   */
  compare(
    opening: readonly ComparableVehicleView[],
    closing: readonly ComparableVehicleView[],
  ): SecondReadComparisonResult {
    const openingByKey = new Map<string, ComparableVehicleView>();

    for (const view of opening) {
      openingByKey.set(view.identityKey, view);
    }

    const closingByKey = new Map<string, ComparableVehicleView>();

    for (const view of closing) {
      closingByKey.set(view.identityKey, view);
    }

    const removedKeys: string[] = [];
    const addedKeys: string[] = [];
    const changedKeys: string[] = [];
    const fieldMutations: SecondReadFieldMutation[] = [];
    const closingOverrides = new Map<string, ComparableVehicleView>();

    for (const [identityKey, openView] of openingByKey) {
      const closeView = closingByKey.get(identityKey);

      if (closeView === undefined) {
        removedKeys.push(identityKey);
        continue;
      }

      let vehicleChanged = false;

      for (const field of COMPARABLE_FIELDS) {
        const openVal = normalizeComparableText(openView[field]);
        const closeVal = normalizeComparableText(closeView[field]);

        if (openVal !== closeVal) {
          vehicleChanged = true;
          fieldMutations.push({
            identityKey,
            field,
            openingValue: openView[field],
            closingValue: closeView[field],
          });
        }
      }

      if (vehicleChanged) {
        changedKeys.push(identityKey);
        closingOverrides.set(identityKey, closeView);
      }
    }

    for (const identityKey of closingByKey.keys()) {
      if (!openingByKey.has(identityKey)) {
        addedKeys.push(identityKey);
      }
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
        closingOverrides,
      });
    }

    const detail = `Closing census turnover (${turnover} = ${removedKeys.length} removed + ${addedKeys.length} added + ${changedKeys.length} changed) exceeded tolerance ${tolerance} (${openingByKey.size} opening, ${closingByKey.size} closing). Yard is kept with prior published inventory while sibling yards still publish.`;

    return SecondReadComparisonResult.Drifted({
      openingCount: openingByKey.size,
      closingCount: closingByKey.size,
      removedKeys,
      addedKeys,
      changedKeys,
      fieldMutations,
      tolerance,
      detail,
    });
  },

  /**
   * Applies closing field values to surviving changed vehicles when a closing
   * pass succeeded within turnover tolerance.
   */
  applyClosingValues(
    openingEntries: readonly { readonly identityKey: string; readonly vehicle: CensusVehicle }[],
    closingEntries: readonly { readonly identityKey: string; readonly vehicle: CensusVehicle }[],
    closingOverrides: ReadonlyMap<string, ComparableVehicleView>,
  ): readonly { readonly identityKey: string; readonly vehicle: CensusVehicle }[] {
    if (closingOverrides.size === 0) return openingEntries;

    const closingVehicleByKey = new Map<string, CensusVehicle>();

    for (const entry of closingEntries) {
      closingVehicleByKey.set(entry.identityKey, entry.vehicle);
    }

    return openingEntries.map((entry) => {
      if (!closingOverrides.has(entry.identityKey)) return entry;
      const closingVehicle = closingVehicleByKey.get(entry.identityKey);

      if (closingVehicle === undefined) return entry;

      return {
        identityKey: entry.identityKey,
        vehicle: closingVehicle,
      };
    });
  },
} as const;
