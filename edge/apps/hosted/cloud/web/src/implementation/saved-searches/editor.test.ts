import { expect, test } from "bun:test";
import {
  buildSavedSearchDraft,
  savedSearchAlertSubscribeHref,
  suggestSavedSearchName,
} from "./editor.tsx";

test("suggestSavedSearchName builds concise human names from search criteria and leaves empty search blank", () => {
  expect(suggestSavedSearchName({})).toBe("");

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

  expect(suggestSavedSearchName({ query: "A".repeat(120) }).length).toBeLessThanOrEqual(80);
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
