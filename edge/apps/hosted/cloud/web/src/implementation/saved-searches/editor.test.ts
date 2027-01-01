import { expect, test } from "bun:test";
import {
  RADIUS_LOCATION_REQUIRED_MESSAGE,
  savedSearchCriteria,
  withSearchOrigin,
} from "@junkyard-index/search/saved-search";
import {
  buildSavedSearchDraft,
  formatSearchCriteriaSummary,
  savedSearchAlertSubscribeHref,
  savedSearchSaveBlockReason,
  suggestSavedSearchName,
} from "./editor.tsx";

test("suggestSavedSearchName builds concise human names from search criteria and leaves empty search blank", () => {
  expect(suggestSavedSearchName({})).toBe("");
  expect(suggestSavedSearchName({ yardTypes: [] })).toBe("");
  expect(suggestSavedSearchName({ arrivalWindow: "7d" })).toBe("");

  expect(suggestSavedSearchName({ query: "2006 Toyota Tundra" })).toBe("2006 Toyota Tundra");

  expect(
    suggestSavedSearchName({
      query: "Toyota Tundra",
      minYear: 2004,
      maxYear: 2006,
      radius: 50,
    }),
  ).toBe("2004-2006 Toyota Tundra within 50 mi");

  expect(
    suggestSavedSearchName({
      minYear: 2015,
      maxYear: 2015,
      facets: { makes: ["Honda"], states: ["TX"] },
    }),
  ).toBe("2015 Honda TX");

  expect(suggestSavedSearchName({ facets: { sources: ["alsauto"] }, yardTypes: [] })).toBe(
    "Al's Auto Salvage",
  );
  expect(suggestSavedSearchName({ facets: { sources: ["alsauto", "row52"] } })).toBe(
    "Al's Auto Salvage, Row52",
  );
  expect(suggestSavedSearchName({ facets: { sources: ["alsauto", "row52", "pyp"] } })).toBe(
    "3 sources",
  );
  expect(suggestSavedSearchName({ facets: { makes: ["Honda"], sources: ["alsauto"] } })).toBe(
    "Honda Al's Auto Salvage",
  );
  expect(
    suggestSavedSearchName({
      facets: { yards: ["Al's Auto Salvage - Main"], sources: ["alsauto"] },
    }),
  ).toBe("Al's Auto Salvage - Main");
  expect(
    suggestSavedSearchName({
      query: "Chevrolet",
      facets: { yards: ["Stricker Auto Parts"], sources: ["hollanderstores"] },
      yardTypes: [],
    }),
  ).toBe("Chevrolet at Stricker Auto Parts");
  expect(
    suggestSavedSearchName({
      query: "Stricker Auto Parts",
      facets: { yards: ["Stricker Auto Parts"], sources: ["hollanderstores"] },
    }),
  ).toBe("Stricker Auto Parts");
  expect(suggestSavedSearchName({ facets: { trims: ["Si"], transmissions: ["Manual"] } })).toBe(
    "Si Manual",
  );

  expect(suggestSavedSearchName({ query: "A".repeat(120) }).length).toBeLessThanOrEqual(80);
});

test("formatSearchCriteriaSummary formats sources, yard types, and arrival windows with chip labels", () => {
  expect(formatSearchCriteriaSummary({})).toBe("All vehicles");
  expect(formatSearchCriteriaSummary({ facets: { sources: ["alsauto"] }, yardTypes: [] })).toBe(
    "Al's Auto Salvage, All yards",
  );
  expect(
    formatSearchCriteriaSummary({
      facets: { sources: ["alsauto"] },
      arrivalWindow: "7d",
      yardTypes: ["full_service"],
    }),
  ).toBe("Al's Auto Salvage, Last 7 days, Full-service only");
  expect(formatSearchCriteriaSummary({ query: "Civic", yardTypes: ["self_service"] })).toBe(
    "Civic",
  );
  expect(
    formatSearchCriteriaSummary({ query: "Civic", yardTypes: ["self_service", "full_service"] }),
  ).toBe("Civic, Full-service included");
});

test("savedSearchAlertSubscribeHref preserves returnTo for both edit and create flows", () => {
  expect(
    savedSearchAlertSubscribeHref({
      rowId: "saved-123",
      search: { query: "Civic" },
    }),
  ).toBe(
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsaved-searches%2Fsaved-123%2Fedit%3Ffocus%3Dalerts",
  );

  expect(
    savedSearchAlertSubscribeHref({
      search: { query: "Honda Civic", minYear: 2006, maxYear: 2011 },
    }),
  ).toBe(
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DHonda%2BCivic%26minYear%3D2006%26maxYear%3D2011",
  );
});

test("buildSavedSearchDraft never stores an untouched suggested name, and preserves user-typed names", () => {
  expect(
    buildSavedSearchDraft({
      name: "Honda Civic within 50 mi",
      nameEdited: false,
      alertsEdited: false,
      full: true,
      canAlert: true,
      alerts: true,
      email: true,
      discord: false,
    }),
  ).toBeNull();

  expect(
    buildSavedSearchDraft({
      name: "Honda Civic within 50 mi",
      nameEdited: false,
      alertsEdited: true,
      full: true,
      canAlert: true,
      alerts: false,
      email: false,
      discord: false,
    }),
  ).toEqual({
    name: "",
    alerts: false,
    email: false,
    discord: false,
  });

  expect(
    buildSavedSearchDraft({
      name: "My Pontiac G6",
      nameEdited: true,
      alertsEdited: false,
      full: true,
      canAlert: true,
      alerts: true,
      email: true,
      discord: false,
    }),
  ).toEqual({
    name: "My Pontiac G6",
    alerts: true,
    email: true,
    discord: false,
  });

  expect(
    buildSavedSearchDraft({
      name: "   ",
      nameEdited: true,
      alertsEdited: false,
      full: true,
      canAlert: true,
      alerts: true,
      email: true,
      discord: false,
    }),
  ).toBeNull();
});

test("savedSearchSaveBlockReason blocks radius without location and allows radius with origin or no radius", () => {
  expect(savedSearchSaveBlockReason({ query: "2006 Honda Civic", radius: 50 })).toBe(
    RADIUS_LOCATION_REQUIRED_MESSAGE,
  );
  expect(savedSearchSaveBlockReason({ radius: 100 })).toBe(RADIUS_LOCATION_REQUIRED_MESSAGE);

  const withOrigin = withSearchOrigin(
    { query: "2006 Honda Civic", radius: 50 },
    { lat: 30.2672, lng: -97.7431 },
  );

  expect(savedSearchSaveBlockReason(withOrigin)).toBeNull();
  expect(savedSearchCriteria(withOrigin).filters.near).toEqual({
    lat: 30.2672,
    lng: -97.7431,
    radiusMiles: 50,
  });

  expect(savedSearchSaveBlockReason({ query: "2006 Honda Civic" })).toBeNull();
});
