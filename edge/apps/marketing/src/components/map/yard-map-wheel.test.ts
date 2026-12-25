import { expect, test } from "bun:test";
import { projectYardLocation, type YardMapView } from "./yard-map-projection.ts";
import { YardMapWheel } from "./yard-map-wheel.ts";

const frame = 1000 / 60;

function zoomed(deltas: readonly number[], every: number) {
  let pending = 0;
  let total = 0;
  let next = 0;

  for (let now = 0; next < deltas.length || Math.abs(pending) > 1e-9; now += frame) {
    for (; next < deltas.length && next * every <= now; next++)
      pending = YardMapWheel.add(pending, deltas[next] ?? 0);
    const step = YardMapWheel.step(pending, frame);
    pending -= step;
    total += step;
  }

  return total;
}

test("a slow pinch and separate wheel notches zoom by everything the visitor asked for", () => {
  expect(zoomed(Array<number>(60).fill(-4), 16)).toBeCloseTo(1.6);
  expect(zoomed([-100], 0)).toBeCloseTo(2 / 3);
  expect(zoomed(Array<number>(4).fill(100), 150)).toBeCloseTo(-8 / 3);
});

test("a hard flick is limited, and turning back takes effect at once", () => {
  // 40 events of 40 pixels ask for 10.7 levels in under 0.7 seconds.
  expect(zoomed(Array<number>(40).fill(-40), 16)).toBeLessThan(5);

  const queued = YardMapWheel.add(0, -1000);
  expect(YardMapWheel.add(queued, 300)).toBeLessThan(0);
});

test("the place under the pointer stays there, also when CSS had scaled the map", () => {
  const view: YardMapView = { center: [30.2672, -97.7431], zoom: 9.5 };
  const pointer = { x: 210, y: -95 };

  const placeAt = (shown: YardMapView, at: typeof pointer) => {
    const [lat, lng] = shown.center;
    const center = projectYardLocation({ lat, lng });
    const scale = 2 ** (shown.zoom - 2);

    return { x: center.x + at.x / scale, y: center.y + at.y / scale };
  };

  for (const scale of [1, 0.26]) {
    const from = { x: pointer.x / scale, y: pointer.y / scale };
    const place = placeAt(view, from);
    const zoomed = placeAt(YardMapWheel.around(view, 10.1, from, pointer), pointer);

    expect(zoomed.x).toBeCloseTo(place.x, 6);
    expect(zoomed.y).toBeCloseTo(place.y, 6);
  }
});
