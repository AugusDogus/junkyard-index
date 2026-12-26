import { describe, expect, test } from "bun:test";
import {
  hasSavedSearchAlertTarget,
  radiusNeedsLocation,
  savedSearchCriteria,
  withSearchOrigin,
} from "@junkyard-index/search/saved-search";
import { Effect, Result } from "effect";
import { decodeSavedSearchChangeResponse } from "../saved-searches/client.ts";
import {
  claimQuickSaveCardShown,
  formatQuickSaveFailure,
  quickSaveAlertCopy,
  quickSaveName,
  shouldShowQuickSaveAlertCard,
} from "./quick-save-alert-card.tsx";

const baseVisibility = {
  viewer: "full" as const,
  savedTier: "full" as const,
  savedCount: 0,
  hasAlertTarget: true,
  missingLocation: false,
  resultCount: 18,
  dismissed: false,
  hasSubscriptionNotice: false,
  hasSavedReceipt: false,
  saveDialogOpen: false,
  alreadySaved: false,
};

describe("shouldShowQuickSaveAlertCard", () => {
  test("shows for Full members with an alert target and positive results on first save or checkout return", () => {
    expect(shouldShowQuickSaveAlertCard(baseVisibility)).toBe(true);
    expect(shouldShowQuickSaveAlertCard({ ...baseVisibility, resultCount: 1 })).toBe(true);
    expect(shouldShowQuickSaveAlertCard({ ...baseVisibility, resultCount: 4 })).toBe(true);
    expect(
      shouldShowQuickSaveAlertCard({
        ...baseVisibility,
        savedCount: 2,
        hasSubscriptionNotice: true,
      }),
    ).toBe(true);
  });

  test("hides for a radius search with no origin, and shows when origin is known or no radius is set", () => {
    const radiusNoOrigin = withSearchOrigin({ query: "2006 Honda Civic", radius: 50 }, null);
    const radiusNoOriginCriteria = savedSearchCriteria(radiusNoOrigin);
    expect(
      shouldShowQuickSaveAlertCard({
        ...baseVisibility,
        hasAlertTarget: hasSavedSearchAlertTarget(
          radiusNoOriginCriteria.query,
          radiusNoOriginCriteria.filters,
        ),
        missingLocation: radiusNeedsLocation(radiusNoOrigin),
      }),
    ).toBe(false);

    const radiusOnlyNoOrigin = withSearchOrigin({ radius: 50 }, null);
    const radiusOnlyCriteria = savedSearchCriteria(radiusOnlyNoOrigin);
    expect(hasSavedSearchAlertTarget(radiusOnlyCriteria.query, radiusOnlyCriteria.filters)).toBe(
      false,
    );
    expect(
      shouldShowQuickSaveAlertCard({
        ...baseVisibility,
        hasAlertTarget: hasSavedSearchAlertTarget(
          radiusOnlyCriteria.query,
          radiusOnlyCriteria.filters,
        ),
        missingLocation: radiusNeedsLocation(radiusOnlyNoOrigin),
      }),
    ).toBe(false);

    const radiusWithOrigin = withSearchOrigin(
      { query: "2006 Honda Civic", radius: 50 },
      { lat: 30.2672, lng: -97.7431 },
    );

    const radiusWithOriginCriteria = savedSearchCriteria(radiusWithOrigin);
    expect(radiusWithOriginCriteria.filters.near).toEqual({
      lat: 30.2672,
      lng: -97.7431,
      radiusMiles: 50,
    });
    expect(
      shouldShowQuickSaveAlertCard({
        ...baseVisibility,
        hasAlertTarget: hasSavedSearchAlertTarget(
          radiusWithOriginCriteria.query,
          radiusWithOriginCriteria.filters,
        ),
        missingLocation: radiusNeedsLocation(radiusWithOrigin),
      }),
    ).toBe(true);

    const noRadius = withSearchOrigin({ query: "2006 Honda Civic" }, null);
    const noRadiusCriteria = savedSearchCriteria(noRadius);
    expect(
      shouldShowQuickSaveAlertCard({
        ...baseVisibility,
        hasAlertTarget: hasSavedSearchAlertTarget(noRadiusCriteria.query, noRadiusCriteria.filters),
        missingLocation: radiusNeedsLocation(noRadius),
      }),
    ).toBe(true);
  });

  test("never shows without an alert target, on zero results, when dismissed, or for non-Full viewers", () => {
    const hiddenCases = [
      { hasAlertTarget: false },
      { missingLocation: true },
      { resultCount: 0 },
      { resultCount: null },
      { dismissed: true },
      { dismissed: true, hasSubscriptionNotice: true },
      { viewer: "guest" as const },
      { viewer: "free" as const, savedTier: "free" as const },
      { viewer: "lite" as const, savedTier: "lite" as const },
      { viewer: "unconfirmed" as const, savedTier: "unconfirmed" as const },
      { savedTier: null },
      { savedTier: "free" as const },
      { savedCount: 1, hasSubscriptionNotice: false },
      { saveDialogOpen: true },
      { hasSavedReceipt: true },
      { alreadySaved: true },
    ];

    for (const overrides of hiddenCases) {
      expect(shouldShowQuickSaveAlertCard({ ...baseVisibility, ...overrides })).toBe(false);
    }
  });
});

describe("quickSaveAlertCopy", () => {
  test("makes daily email alerts explicit and adapts when channels change", () => {
    const emailOnly = quickSaveAlertCopy({
      name: "2006 Honda Civic within 50 mi",
      email: true,
      discord: false,
    });

    expect(emailOnly.heading).toBe(
      'Save "2006 Honda Civic within 50 mi" and get daily arrival alerts?',
    );
    expect(emailOnly.description).toContain("daily email");
    expect(emailOnly.submitLabel).toBe("Save this and alert me");
    expect(emailOnly.description).not.toContain("\u2014");

    const both = quickSaveAlertCopy({
      name: "2006 Honda Civic",
      email: true,
      discord: true,
    });

    expect(both.description).toContain("daily email and Discord");
    expect(both.submitLabel).toBe("Save this and alert me");

    const discordOnly = quickSaveAlertCopy({
      name: "2006 Honda Civic",
      email: false,
      discord: true,
    });

    expect(discordOnly.description).toContain("daily Discord");
    expect(discordOnly.submitLabel).toBe("Save this and alert me");

    const alertsOff = quickSaveAlertCopy({
      name: "2006 Honda Civic",
      email: false,
      discord: false,
    });

    expect(alertsOff.heading).toBe('Save "2006 Honda Civic"?');
    expect(alertsOff.submitLabel).toBe("Save this search");
  });
});

describe("formatQuickSaveFailure", () => {
  test("reports unconfirmed for a 200 with an unreadable body and a 504 with an HTML body", async () => {
    const bad200 = await Effect.runPromise(
      Effect.result(
        decodeSavedSearchChangeResponse(
          new Response("{truncated", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );

    expect(Result.isFailure(bad200)).toBe(true);

    if (Result.isFailure(bad200)) {
      expect(formatQuickSaveFailure(bad200.failure)).toEqual({
        savedStatus: "unconfirmed",
        message:
          "We could not confirm whether this search was saved. Check Saved searches before trying again.",
      });
    }

    const html504 = await Effect.runPromise(
      Effect.result(
        decodeSavedSearchChangeResponse(
          new Response("<html><body>504 Gateway Time-out</body></html>", {
            status: 504,
            headers: { "content-type": "text/html" },
          }),
        ),
      ),
    );

    expect(Result.isFailure(html504)).toBe(true);

    if (Result.isFailure(html504)) {
      expect(formatQuickSaveFailure(html504.failure)).toEqual({
        savedStatus: "unconfirmed",
        message:
          "We could not confirm whether this search was saved. Check Saved searches before trying again.",
      });
    }
  });

  test("only reports not_saved when our server returned its own readable refusal", () => {
    expect(formatQuickSaveFailure(null)).toEqual({
      savedStatus: "unconfirmed",
      message:
        "We could not confirm whether this search was saved. Check Saved searches before trying again.",
    });

    expect(
      formatQuickSaveFailure({ kind: "unconfirmed", status: 0, message: "Network error" }),
    ).toEqual({
      savedStatus: "unconfirmed",
      message:
        "We could not confirm whether this search was saved. Check Saved searches before trying again.",
    });

    expect(
      formatQuickSaveFailure({ kind: "unconfirmed", status: 500, message: "Edge error" }),
    ).toEqual({
      savedStatus: "unconfirmed",
      message:
        "We could not confirm whether this search was saved. Check Saved searches before trying again.",
    });

    expect(formatQuickSaveFailure({ kind: "refused", status: 401, message: "Sign in" })).toEqual({
      savedStatus: "not_saved",
      message: "This search was not saved because your session expired. Sign in and try again.",
    });

    expect(
      formatQuickSaveFailure({
        kind: "refused",
        status: 503,
        message: "Subscription status could not be verified.",
      }),
    ).toEqual({
      savedStatus: "not_saved",
      message: "This search was not saved. Subscription status could not be verified.",
    });

    expect(
      formatQuickSaveFailure({
        kind: "refused",
        status: 400,
        message: "Add a car first, so we know what to alert you about.",
      }),
    ).toEqual({
      savedStatus: "not_saved",
      message: "This search was not saved. Add a car first, so we know what to alert you about.",
    });
  });
});

describe("quickSaveName", () => {
  test("uses filter chip display names for sources and other filters instead of raw codes", () => {
    expect(quickSaveName({ query: "2006 Honda Civic", radius: 50 })).toBe(
      "2006 Honda Civic within 50 mi",
    );
    expect(quickSaveName({ facets: { trims: ["Si"], transmissions: ["Manual"] } })).toBe(
      "Si Manual",
    );
    expect(quickSaveName({ facets: { sources: ["alsauto"] }, yardTypes: [] })).toBe(
      "Al's Auto Salvage",
    );
    expect(quickSaveName({ facets: { sources: ["row52"] } })).toBe("Row52");
    expect(quickSaveName({ facets: { sources: ["alsauto", "pyp"] } })).toBe(
      "Al's Auto Salvage, LKQ Pick Your Part",
    );
    expect(quickSaveName({ facets: { sources: ["alsauto", "row52", "pyp"] } })).toBe("3 sources");
    expect(quickSaveName({ minYear: 2010, facets: { sources: ["alsauto"] } })).toBe(
      "2010+ Al's Auto Salvage",
    );
    expect(quickSaveName({ facets: { yards: ["Pick-n-Pull - Austin"], states: ["Texas"] } })).toBe(
      "Pick-n-Pull - Austin Texas",
    );
  });
});

describe("claimQuickSaveCardShown", () => {
  test("claims once per search only when the unsaved card is actually visible", () => {
    const seen = new Set<string>();

    expect(
      claimQuickSaveCardShown(seen, "search-a", {
        hasSavedResult: false,
        documentVisible: false,
        intersecting: true,
      }),
    ).toBe(false);

    expect(
      claimQuickSaveCardShown(seen, "search-a", {
        hasSavedResult: false,
        documentVisible: true,
        intersecting: false,
      }),
    ).toBe(false);

    expect(
      claimQuickSaveCardShown(seen, "search-a", {
        hasSavedResult: true,
        documentVisible: true,
        intersecting: true,
      }),
    ).toBe(false);

    expect(
      claimQuickSaveCardShown(seen, "search-a", {
        hasSavedResult: false,
        documentVisible: true,
        intersecting: true,
      }),
    ).toBe(true);

    // Deduplicated across re-renders for the same search
    expect(
      claimQuickSaveCardShown(seen, "search-a", {
        hasSavedResult: false,
        documentVisible: true,
        intersecting: true,
      }),
    ).toBe(false);

    // Fires again once for a distinct search
    expect(
      claimQuickSaveCardShown(seen, "search-b", {
        hasSavedResult: false,
        documentVisible: true,
        intersecting: true,
      }),
    ).toBe(true);
  });
});
