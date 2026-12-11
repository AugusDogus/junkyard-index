import { expect, test } from "bun:test";
import { computeGeoBounds } from "./search-distance.ts";

test("computeGeoBounds bounds mid-latitude radius tightly and safely", () => {
  const bounds = computeGeoBounds({ lat: 34.0522, lng: -118.2437, meters: 80467 });

  expect(bounds.minLat).toBeLessThan(33.33);
  expect(bounds.maxLat).toBeGreaterThan(34.77);
  expect(bounds.minLng).not.toBeNull();
  expect(bounds.maxLng).not.toBeNull();
  expect(bounds.minLng ?? 0).toBeLessThan(-119.1);
  expect(bounds.maxLng ?? 0).toBeGreaterThan(-117.38);
});

test("computeGeoBounds drops longitude bounds across antimeridian or near poles", () => {
  const antimeridian = computeGeoBounds({ lat: 0, lng: 179.9, meters: 100000 });
  expect(antimeridian.minLng).toBeNull();
  expect(antimeridian.maxLng).toBeNull();

  const polar = computeGeoBounds({ lat: 89.8, lng: 0, meters: 100000 });
  expect(polar.minLng).toBeNull();
  expect(polar.maxLng).toBeNull();
  expect(polar.maxLat).toBe(90);
});
