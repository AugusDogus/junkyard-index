import { describe, expect, test } from "bun:test";
import {
  getYardMapBounds,
  getYardMapView,
  hasMapCoordinates,
  projectYardLocation,
  type YardMapView,
} from "./yard-map-projection.ts";

/** Where a location lands in a viewport showing `view`, in pixels. */
function onScreen(
  view: YardMapView,
  location: { lat: number; lng: number },
  width: number,
  height: number,
) {
  const center = projectYardLocation({
    lat: view.center[0],
    lng: view.center[1],
  });

  const point = projectYardLocation(location);
  const scale = 2 ** (view.zoom - 2);

  return {
    x: width / 2 + (point.x - center.x) * scale,
    y: height / 2 + (point.y - center.y) * scale,
  };
}

describe("yard map projection", () => {
  test("uses Web Mercator coordinates and keeps the poles finite", () => {
    expect(projectYardLocation({ lat: 0, lng: 0 })).toEqual({ x: 512, y: 512 });
    expect(projectYardLocation({ lat: 0, lng: -90 })).toEqual({
      x: 256,
      y: 512,
    });
    expect(projectYardLocation({ lat: 85.05112878, lng: 180 }).y).toBeCloseTo(0);
    expect(Number.isFinite(projectYardLocation({ lat: -90, lng: 0 }).y)).toBe(true);
  });

  test("fits every valid yard, including locations outside the initial coverage", () => {
    const locations = [
      { lat: 61.2, lng: -149.9 },
      { lat: 21.3, lng: -157.8 },
      { lat: 47.6, lng: -52.7 },
    ];

    const bounds = getYardMapBounds(locations, "all");

    for (const location of locations) {
      const point = projectYardLocation(location);
      expect(point.x).toBeGreaterThan(bounds.left);
      expect(point.x).toBeLessThan(bounds.left + bounds.width);
      expect(point.y).toBeGreaterThan(bounds.top);
      expect(point.y).toBeLessThan(bounds.top + bounds.height);
    }
  });

  test("the all-yards frame fits Alaska and Florida inside desktop viewports", () => {
    const locations = [
      { lat: 61.2, lng: -149.9 },
      { lat: 25.8, lng: -80.2 },
    ];

    const width = 916;
    const height = 512;
    const view = getYardMapView(locations, width, height, "all");

    for (const location of locations) {
      const point = onScreen(view, location, width, height);
      expect(point.x).toBeGreaterThan(12);
      expect(point.x).toBeLessThan(width - 12);
      expect(point.y).toBeGreaterThan(12);
      expect(point.y).toBeLessThan(height - 12);
    }
  });

  const anchorage = { lat: 61.2, lng: -149.9 };
  const honolulu = { lat: 21.3, lng: -157.8 };

  const lower48 = [
    { lat: 44.34, lng: -69.66 }, // Maine
    { lat: 25.8, lng: -80.2 }, // Miami
    { lat: 32.7, lng: -117.1 }, // San Diego
    { lat: 47.6, lng: -122.3 }, // Seattle
    { lat: 53.57, lng: -113.65 }, // Edmonton
  ];

  for (const [name, width, height, controls] of [
    ["desktops", 916, 512, 0],
    ["phones", 356, 285, 56],
  ] as const) {
    test(`${name} open on the lower 48 at a readable scale, leaving Alaska and Hawaii to panning`, () => {
      const view = getYardMapView([anchorage, honolulu, ...lower48], width, height);

      for (const location of lower48) {
        const point = onScreen(view, location, width, height);
        expect(point.x).toBeGreaterThan(12);
        expect(point.x).toBeLessThan(width - 12 - controls);
        expect(point.y).toBeGreaterThan(12);
        expect(point.y).toBeLessThan(height - 12);
      }

      // Alaska and Hawaii no longer shrink the map into a corner.
      expect(onScreen(view, anchorage, width, height).x).toBeLessThan(0);
      expect(onScreen(view, honolulu, width, height).x).toBeLessThan(0);
      expect(getYardMapBounds([anchorage, honolulu, ...lower48])).toEqual(
        getYardMapBounds(lower48),
      );
      // The lower 48 spans most of the map's width instead of a corner of it.
      const west = onScreen(view, { lat: 47.6, lng: -122.3 }, width, height).x;
      const east = onScreen(view, { lat: 44.34, lng: -69.66 }, width, height).x;
      expect(east - west).toBeGreaterThan((width - controls) * 0.6);
    });
  }

  test("a filtered map fits only its matches, zoomed in but not past a town", () => {
    const texas = [
      { lat: 29.76, lng: -95.37 }, // Houston
      { lat: 32.78, lng: -96.8 }, // Dallas
      { lat: 31.76, lng: -106.49 }, // El Paso
    ];

    const width = 916;
    const height = 512;
    const view = getYardMapView(texas, width, height, "matches");

    for (const location of texas) {
      const point = onScreen(view, location, width, height);
      expect(point.x).toBeGreaterThan(12);
      expect(point.x).toBeLessThan(width - 12);
      expect(point.y).toBeGreaterThan(12);
      expect(point.y).toBeLessThan(height - 12);
    }

    expect(view.zoom).toBeGreaterThan(getYardMapView(lower48, width, height).zoom + 1);
    const single = getYardMapView([texas[0] ?? anchorage], width, height, "matches").zoom;
    expect(single).toBeGreaterThan(9);
    expect(single).toBeLessThanOrEqual(10);
    // Alaska alone frames Alaska, not the lower 48.
    const alaska = getYardMapView([anchorage], width, height, "matches");
    const point = onScreen(alaska, anchorage, width, height);
    expect(point.x).toBeCloseTo(width / 2, 0);
    // No matches falls back to the lower 48.
    expect(getYardMapView([], width, height, "matches")).toEqual(getYardMapView([], width, height));
  });

  test("ignores missing-coordinate sentinels and invalid locations", () => {
    const invalid = [
      { lat: 0, lng: 0 },
      { lat: 91, lng: -80 },
      { lat: 40, lng: NaN },
      { lat: 40, lng: 181 },
    ];

    expect(invalid.some(hasMapCoordinates)).toBe(false);
    expect(getYardMapBounds(invalid)).toEqual(getYardMapBounds([]));
  });
});
