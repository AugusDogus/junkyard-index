import { expect, test } from "bun:test";
import { Schema } from "effect";
import { fixture } from "../test/search-inventory.ts";
import { alertEligible, alertPreview, AlertPreview } from "./alert-preview.ts";

const projected = fixture(1, { observed_arrival_at: null, color: null });

test("previews preserve arrival provenance, trim links and omit absent optional fields", () => {
  const preview = alertPreview(projected);
  expect(preview).toEqual({
    id: projected.vin,
    vin: projected.vin,
    year: 2017,
    make: "Audi",
    model: "SQ5",
    color: "",
    stockNumber: "",
    arrivalDate: { kind: "unknown" },
    source: "ipullupull",
    locationCode: "example",
    locationName: "Example Yard",
    locationCity: "Example",
    state: "Iowa",
    stateAbbr: "IA",
    lat: 41,
    lng: -93,
    distance: null,
    section: "",
    row: "",
    space: "",
    imageUrl: null,
    detailsUrl: null,
    partsUrl: "",
    pricesUrl: "",
    isMissing: false,
    missingRunCount: 0,
  });

  const withDetails = alertPreview({
    ...projected,
    detailsUrl: " https://example.invalid/vehicle ",
    engine: "V6",
    trim: "Premium",
    transmission: "Automatic",
    sourceModel: "Example model",
    missingSinceAt: 1,
  });

  expect(withDetails).toEqual({
    ...preview,
    detailsUrl: "https://example.invalid/vehicle",
    engine: "V6",
    trim: "Premium",
    transmission: "Automatic",
    sourceModel: "Example model",
    missingSinceAt: "1970-01-01T00:00:01.000Z",
  });
  expect(
    Schema.is(AlertPreview)({ ...preview, arrivalDate: { kind: "seen", date: "invalid" } }),
  ).toBe(false);
  expect(
    Schema.is(AlertPreview)({ ...preview, arrivalDate: { kind: "yard", date: "2026-11-27" } }),
  ).toBe(true);
});

test("either invalid coordinate clears both preview coordinates", () => {
  for (const [lat, lng] of [
    [90, -180],
    [-90, 180],
  ] as const) {
    const preview = alertPreview({ ...projected, _geoloc: { lat, lng } });
    expect([preview.lat, preview.lng]).toEqual([lat, lng]);
  }

  for (const [lat, lng] of [
    [-91, 170],
    [85, 181],
  ] as const) {
    const preview = alertPreview({ ...projected, _geoloc: { lat, lng } });
    expect([preview.lat, preview.lng]).toEqual([0, 0]);
  }
});

test("each missing indicator independently excludes a retained vehicle from alerts", () => {
  expect(alertEligible(projected)).toBe(true);

  for (const indicator of [{ isMissing: true }, { missingSinceAt: 0 }, { missingRunCount: 1 }])
    expect(alertEligible({ ...projected, ...indicator })).toBe(false);
});
