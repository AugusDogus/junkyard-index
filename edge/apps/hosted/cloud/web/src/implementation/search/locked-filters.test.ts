import { describe, expect, test } from "bun:test";
import {
  describeLockedUrlFilters,
  formatArrivalWindowLabel,
  formatFacetLabel,
  formatYardTypesLabel,
} from "./locked-filters.ts";

describe("describeLockedUrlFilters", () => {
  test("returns null for paid viewers or searches without facets", () => {
    expect(
      describeLockedUrlFilters({ facets: { states: ["Texas"] }, yardTypes: [] }, true),
    ).toBeNull();
    expect(describeLockedUrlFilters({ query: "Civic" }, false)).toBeNull();
  });

  test("identifies scope filters (state, source, yards) unlockable via 7-day window", () => {
    const stateLocked = describeLockedUrlFilters(
      { facets: { states: ["Texas"] }, yardTypes: [] },
      false,
    );

    expect(stateLocked).not.toBeNull();
    expect(stateLocked?.summary).toBe("Texas");
    expect(stateLocked?.canUnlockWith7d).toBe(true);

    const pypLocked = describeLockedUrlFilters(
      { facets: { sources: ["pyp"] }, yardTypes: [] },
      false,
    );

    expect(pypLocked?.summary).toBe("LKQ Pick Your Part");
    expect(pypLocked?.canUnlockWith7d).toBe(true);

    const chainLocked = describeLockedUrlFilters(
      {
        facets: { yards: ["Pick-n-Pull - Austin", "Pick-n-Pull - Dallas", "Pick-n-Pull - Waco"] },
        yardTypes: [],
      },
      false,
    );

    expect(chainLocked?.summary).toBe("3 yards");
    expect(chainLocked?.canUnlockWith7d).toBe(true);
  });

  test("returns null for scope filters when an arrival window is already active", () => {
    expect(
      describeLockedUrlFilters(
        { arrivalWindow: "7d", facets: { states: ["Texas"], sources: ["pyp"] }, yardTypes: [] },
        false,
      ),
    ).toBeNull();
  });

  test("marks power filters as non-7d-unlockable and clears only locked facets", () => {
    const mixed = describeLockedUrlFilters(
      {
        query: "Civic",
        arrivalWindow: "7d",
        facets: { states: ["Texas"], makes: ["Honda"], colors: ["White"] },
      },
      false,
    );

    expect(mixed).not.toBeNull();
    expect(mixed?.summary).toBe("Honda and White");
    expect(mixed?.canUnlockWith7d).toBe(false);

    const cleared = mixed?.clearLocked({
      query: "Civic",
      arrivalWindow: "7d",
      facets: { states: ["Texas"], makes: ["Honda"], colors: ["White"] },
    });

    expect(cleared).toEqual({
      query: "Civic",
      arrivalWindow: "7d",
      facets: { states: ["Texas"] },
    });
  });

  test("formatFacetLabel resolves known source display names for guests and paid users", () => {
    expect(formatFacetLabel("sources", ["alsauto"])).toBe("Al's Auto Salvage");
    expect(formatFacetLabel("sources", ["pyp"])).toBe("LKQ Pick Your Part");
    expect(formatFacetLabel("sources", ["pyp", "row52"])).toBe("LKQ Pick Your Part, Row52");
    expect(formatFacetLabel("sources", ["pyp", "row52", "pullapart"])).toBe("3 sources");
  });

  test("formatArrivalWindowLabel and formatYardTypesLabel match filter chip labels", () => {
    expect(formatArrivalWindowLabel("24h")).toBe("Last 24 hours");
    expect(formatArrivalWindowLabel("48h")).toBe("Last 48 hours");
    expect(formatArrivalWindowLabel("7d")).toBe("Last 7 days");

    expect(formatYardTypesLabel(undefined)).toBeNull();
    expect(formatYardTypesLabel(["self_service"])).toBeNull();
    expect(formatYardTypesLabel([])).toBe("All yards");
    expect(formatYardTypesLabel(["full_service"])).toBe("Full-service only");
    expect(formatYardTypesLabel(["self_service", "full_service"])).toBe("Full-service included");
  });
});
