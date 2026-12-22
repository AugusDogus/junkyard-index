import { expect, test } from "bun:test";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { AsyncResult } from "effect/reactivity";
import type { BuyerPage } from "./guest-page.ts";
import { syncPaidCardsState, type PaidCardsState } from "./paid-cards.tsx";
import { resolveDisplayedSearchPage } from "./results.tsx";

function sampleCard(overrides: Partial<SearchCard> & { readonly objectID: string }): SearchCard {
  return {
    source: "pyp",
    vin: "1FTFW1ET5EFA12345",
    year: 2014,
    make: "FORD",
    model: "F-150",
    sourceModel: "F-150",
    color: "White",
    trim: "XLT",
    transmission: "Automatic",
    engine: "3.5L V6",
    imageUrl: null,
    stockNumber: "1001",
    detailsUrl: null,
    locationCode: "victorville",
    locationName: "Pick Your Part - Victorville",
    locationCity: "Victorville",
    stateAbbr: "CA",
    section: "A",
    row: "12",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-20T00:00:00.000Z" },
    _geoloc: { lat: 34.5362, lng: -117.2912 },
    ...overrides,
  };
}

function pageOf(nbHits: number, hits: readonly SearchCard[]): BuyerPage {
  return { viewer: "full", nbHits, extraFullServiceCount: 0, hits };
}

test("keeps previous queryString during Initial loading so PaidCards never mounts stale hits under the new key", () => {
  const victorville = pageOf(486_000, [
    sampleCard({
      objectID: "ca-1",
      locationName: "Pick Your Part - Victorville",
      stateAbbr: "CA",
    }),
  ]);

  const ncNearby = pageOf(11_695, [
    sampleCard({
      objectID: "nc-1",
      year: 2016,
      make: "TOYOTA",
      model: "TACOMA",
      locationCode: "greensboro",
      locationName: "LKQ Greensboro",
      locationCity: "Greensboro",
      stateAbbr: "NC",
      _geoloc: { lat: 36.0726, lng: -79.792 },
    }),
  ]);

  // 1. Initial unfiltered page succeeds.
  const step1 = resolveDisplayedSearchPage("", AsyncResult.success(victorville), null, null);
  expect(step1.updating).toBe(false);
  expect(step1.resolved).toEqual({ queryString: "", page: victorville });

  // 2. Paid user applies radius=100 & sort=distance: atom is Initial on first render.
  const radiusQuery = "?radius=100&sort=distance&lat=35.67&lng=-79.81";

  const step2 = resolveDisplayedSearchPage(
    radiusQuery,
    AsyncResult.initial(true),
    null,
    step1.nextPrevious,
  );

  expect(step2.updating).toBe(true);
  // Key MUST stay on "" (matching victorville), never radiusQuery!
  expect(step2.resolved).toEqual({ queryString: "", page: victorville });

  // 3. New query resolves with NC results.
  const step3 = resolveDisplayedSearchPage(
    radiusQuery,
    AsyncResult.success(ncNearby),
    null,
    step2.nextPrevious,
  );

  expect(step3.updating).toBe(false);
  expect(step3.resolved).toEqual({ queryString: radiusQuery, page: ncNearby });
});

test("transitions paid viewer cleanly from q=Honda to q=Subaru across Initial -> Success", () => {
  const honda = pageOf(42, [
    sampleCard({ objectID: "honda-1", make: "HONDA", model: "CIVIC", stateAbbr: "NC" }),
  ]);

  const subaru = pageOf(19, [
    sampleCard({ objectID: "subaru-1", make: "SUBARU", model: "OUTBACK", stateAbbr: "NC" }),
  ]);

  const s1 = resolveDisplayedSearchPage("?q=Honda", AsyncResult.success(honda), null, null);
  expect(s1.resolved?.queryString).toBe("?q=Honda");

  const s2 = resolveDisplayedSearchPage(
    "?q=Subaru",
    AsyncResult.initial(true),
    null,
    s1.nextPrevious,
  );

  expect(s2.updating).toBe(true);
  expect(s2.resolved?.queryString).toBe("?q=Honda");
  expect(s2.resolved?.page).toBe(honda);

  const s3 = resolveDisplayedSearchPage(
    "?q=Subaru",
    AsyncResult.success(subaru),
    null,
    s2.nextPrevious,
  );

  expect(s3.updating).toBe(false);
  expect(s3.resolved?.queryString).toBe("?q=Subaru");
  expect(s3.resolved?.page).toBe(subaru);
});

test("syncPaidCardsState resets hits, total, and pagination whenever first prop reference changes", () => {
  const honda = pageOf(48, [sampleCard({ objectID: "honda-1", make: "HONDA", model: "CIVIC" })]);
  const hondaPage2 = sampleCard({ objectID: "honda-2", make: "HONDA", model: "ACCORD" });

  const subaru = pageOf(12, [
    sampleCard({ objectID: "subaru-1", make: "SUBARU", model: "OUTBACK" }),
  ]);

  const mounted: PaidCardsState = {
    first: honda,
    hits: [...honda.hits, hondaPage2],
    total: 48,
    next: 2,
  };

  // Same reference preserves appended pages.
  expect(syncPaidCardsState(mounted, honda)).toBe(mounted);

  // New `first` prop immediately resets to the new hits (defense-in-depth).
  const reset = syncPaidCardsState(mounted, subaru);
  expect(reset).toEqual({
    first: subaru,
    hits: subaru.hits,
    total: 12,
    next: 1,
  });
});
