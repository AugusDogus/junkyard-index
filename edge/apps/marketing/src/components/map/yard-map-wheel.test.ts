import { expect, test } from "bun:test";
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
