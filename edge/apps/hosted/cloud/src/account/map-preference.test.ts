import { expect, test } from "bun:test";
import { SearchLocationPreference } from "@junkyard-index/inventory/map-location";
import { Schema } from "effect";
import { decodeSearchLocationRow } from "./map-preference.ts";

test("encodes a saved ZIP row into the SearchLocationPreference shape expected by x-jyi-location", () => {
  const pref = decodeSearchLocationRow({
    mode: "zip",
    zipCode: "27248",
    lat: 35.7917,
    lng: -79.7132,
  });

  expect(pref).toEqual({
    mode: "zip",
    zipCode: "27248",
    lat: 35.7917,
    lng: -79.7132,
  });
  expect(Schema.is(SearchLocationPreference)(pref)).toBe(true);
});

test("returns auto mode for an auto preference or incomplete ZIP coordinates", () => {
  const autoPref = decodeSearchLocationRow({
    mode: "auto",
    zipCode: null,
    lat: null,
    lng: null,
  });

  const invalidZipPref = decodeSearchLocationRow({
    mode: "zip",
    zipCode: "27248",
    lat: 91,
    lng: -79.7132,
  });

  expect(autoPref).toEqual({ mode: "auto", zipCode: null, lat: null, lng: null });
  expect(invalidZipPref).toEqual({ mode: "auto", zipCode: null, lat: null, lng: null });
  expect(Schema.is(SearchLocationPreference)(autoPref)).toBe(true);
});

test("returns null when the account has no saved location row", () => {
  expect(decodeSearchLocationRow(undefined)).toBeNull();
});
