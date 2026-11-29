import type { Page } from "playwright-core";
import type { Walk } from "./harness";
import { settle } from "./probes";

/**
 * Logs every draw of the yard marker canvas: when it cleared, how much CSS
 * scales the canvas on screen, and each marker's diameter in CSS px. Plain
 * markers are stamped from sprites (`drawImage`, whose width is the marker
 * plus 2 device px of padding on each side); the rest are two filled arcs,
 * the first being the marker's full disc.
 */
export function instrumentMarkers() {
  type Draw = { t: number; scale: number; sizes: number[]; fills: number };
  const draws: Draw[] = [];
  Object.defineProperty(window, "__walkDraws", {
    value: draws,
    configurable: true,
  });
  const proto = CanvasRenderingContext2D.prototype;
  const arcs = new WeakMap<CanvasRenderingContext2D, number>();
  const isMarkers = (context: CanvasRenderingContext2D) =>
    context.canvas instanceof HTMLCanvasElement &&
    context.canvas.classList.contains("yard-map-markers");
  const current = () => draws[draws.length - 1];
  const clearRect = proto.clearRect;
  proto.clearRect = function (
    this: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ) {
    if (isMarkers(this) && this.canvas instanceof HTMLCanvasElement) {
      const width = this.canvas.offsetWidth;
      const scale =
        width > 0 ? this.canvas.getBoundingClientRect().width / width : 1;
      if (draws.length > 4000) draws.splice(0, 1000);
      draws.push({ t: performance.now(), scale, sizes: [], fills: 0 });
    }
    clearRect.call(this, x, y, w, h);
  };
  const drawImage = proto.drawImage;
  proto.drawImage = function (
    this: CanvasRenderingContext2D,
    ...args: unknown[]
  ) {
    const width = args[3];
    const draw = current();
    if (
      isMarkers(this) &&
      draw &&
      args.length === 5 &&
      typeof width === "number"
    )
      draw.sizes.push(width - 4 / window.devicePixelRatio);
    Reflect.apply(drawImage, this, args);
  };
  const arc = proto.arc;
  proto.arc = function (
    this: CanvasRenderingContext2D,
    ...args: Parameters<CanvasRenderingContext2D["arc"]>
  ) {
    if (isMarkers(this)) arcs.set(this, args[2]);
    arc.apply(this, args);
  };
  const fill = proto.fill;
  proto.fill = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
    const radius = arcs.get(this);
    const draw = current();
    if (isMarkers(this) && draw && radius !== undefined) {
      if (draw.fills % 2 === 0) draw.sizes.push(radius * 2);
      draw.fills += 1;
    }
    Reflect.apply(fill, this, args);
  };
}

type DrawSummary = {
  draws: number;
  minSize: number | null;
  maxSize: number | null;
  minScale: number;
  maxScale: number;
};

async function drawsSince(page: Page, since: number): Promise<DrawSummary> {
  return page.evaluate((start) => {
    const raw: unknown = Reflect.get(window, "__walkDraws");
    const draws = Array.isArray(raw) ? raw : [];
    let minSize: number | null = null;
    let maxSize: number | null = null;
    let minScale = 1;
    let maxScale = 1;
    let count = 0;
    for (const draw of draws) {
      if (
        typeof draw !== "object" ||
        draw === null ||
        !("t" in draw) ||
        typeof draw.t !== "number" ||
        draw.t < start
      )
        continue;
      count += 1;
      if ("scale" in draw && typeof draw.scale === "number") {
        minScale = Math.min(minScale, draw.scale);
        maxScale = Math.max(maxScale, draw.scale);
      }
      if ("sizes" in draw && Array.isArray(draw.sizes))
        for (const size of draw.sizes)
          if (typeof size === "number") {
            minSize = minSize === null ? size : Math.min(minSize, size);
            maxSize = maxSize === null ? size : Math.max(maxSize, size);
          }
    }
    return { draws: count, minSize, maxSize, minScale, maxScale };
  }, since);
}

const now = (page: Page) => page.evaluate(() => performance.now());

/** The map's zoom, from the `at=lat,lng,zoom` it keeps in the URL; null before the first move. */
async function mapZoom(page: Page): Promise<number | null> {
  await page.waitForTimeout(400);
  const at = new URL(page.url()).searchParams.get("at");
  const zoom = at ? Number(at.split(",")[2]) : Number.NaN;
  return Number.isFinite(zoom) ? zoom : null;
}

/** Pins whose centers land on no drawn marker pixel, of those inside the map. */
async function alignment(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas.yard-map-markers");
    const map = document.querySelector(".yard-map");
    if (!(canvas instanceof HTMLCanvasElement) || !map)
      return { checked: 0, misses: 0 };
    const context = canvas.getContext("2d");
    if (!context) return { checked: 0, misses: 0 };
    const canvasBox = canvas.getBoundingClientRect();
    const mapBox = map.getBoundingClientRect();
    const k = canvas.width / canvasBox.width;
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let checked = 0;
    let misses = 0;
    for (const pin of document.querySelectorAll(".yard-map-pin")) {
      const box = pin.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      if (
        x < mapBox.left + 6 ||
        y < mapBox.top + 6 ||
        x > mapBox.right - 6 ||
        y > mapBox.bottom - 6
      )
        continue;
      checked += 1;
      const px = Math.round((x - canvasBox.left) * k);
      const py = Math.round((y - canvasBox.top) * k);
      if ((data[(py * canvas.width + px) * 4 + 3] ?? 0) < 100) misses += 1;
    }
    return { checked, misses };
  });
}

/** Opens the map and waits until the canvas has drawn every yard. */
export async function openMap(walk: Walk, path: string) {
  const { page } = walk;
  const response = await page.goto(walk.url(path), { waitUntil: "load" });
  walk.check(
    "map page loads",
    (response?.status() ?? 0) < 400,
    `HTTP ${response?.status() ?? "no response"}`,
  );
  await page
    .locator(".yard-map-pin")
    .first()
    .waitFor({ state: "attached", timeout: 30_000 });
  await page
    .waitForFunction(() => !document.querySelector(".yard-map-dots"), null, {
      timeout: 30_000,
    })
    .catch(() => undefined);
  await settle(page, 1200);
  await page.evaluate(() =>
    document.querySelector(".yard-map")?.scrollIntoView({ block: "center" }),
  );
  await settle(page, 600);
}

/** The overview frames the yards: most pins inside the map, spread across it. */
export async function checkFraming(walk: Walk) {
  const frame = await walk.page.evaluate(() => {
    const map = document.querySelector(".yard-map")?.getBoundingClientRect();
    if (!map) return null;
    const centers = [...document.querySelectorAll(".yard-map-pin")].map(
      (pin) => {
        const box = pin.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      },
    );
    const inside = centers.filter(
      ({ x, y }) =>
        x >= map.left && x <= map.right && y >= map.top && y <= map.bottom,
    );
    const xs = inside.map(({ x }) => x);
    const ys = inside.map(({ y }) => y);
    return {
      map: { width: map.width, height: map.height },
      pins: centers.length,
      inside: inside.length,
      spreadX: xs.length ? (Math.max(...xs) - Math.min(...xs)) / map.width : 0,
      spreadY: ys.length ? (Math.max(...ys) - Math.min(...ys)) / map.height : 0,
      dotsStillShown: !!document.querySelector(".yard-map-dots"),
    };
  });
  await walk.step("map-overview");
  walk.check(
    "map frames the yards",
    !!frame &&
      frame.pins > 50 &&
      frame.inside / frame.pins >= 0.9 &&
      frame.spreadX >= 0.5 &&
      frame.spreadY >= 0.3,
    frame
      ? `${frame.inside}/${frame.pins} pins inside a ${Math.round(frame.map.width)}x${Math.round(frame.map.height)} map, spread ${(frame.spreadX * 100).toFixed(0)}% wide and ${(frame.spreadY * 100).toFixed(0)}% tall`
      : "No .yard-map on the page.",
    frame,
  );
  walk.check(
    "marker canvas replaced the static dots",
    !!frame && !frame.dotsStillShown,
    frame?.dotsStillShown
      ? "The server's static SVG dots are still shown."
      : "Canvas markers are drawn.",
  );
}

type Gesture = { name: string; run: () => Promise<void> };

/** Runs gestures and checks markers keep a constant on-screen size through each. */
export async function checkZoomGestures(walk: Walk, gestures: Gesture[]) {
  const results: (DrawSummary & {
    gesture: string;
    zoomBefore: number | null;
    zoomAfter: number | null;
  })[] = [];
  for (const gesture of gestures) {
    const start = await now(walk.page);
    const zoomBefore = await mapZoom(walk.page);
    await gesture.run();
    await settle(walk.page, 900);
    await walk.step(`map-${gesture.name}`);
    results.push({
      gesture: gesture.name,
      zoomBefore,
      zoomAfter: await mapZoom(walk.page),
      ...(await drawsSince(walk.page, start)),
    });
  }
  const idle = results.filter(
    (result) =>
      result.zoomAfter === null || result.zoomBefore === result.zoomAfter,
  );
  walk.check(
    "zoom gestures change the map zoom",
    idle.length === 0,
    results
      .map(
        (result) =>
          `${result.gesture}: zoom ${result.zoomBefore ?? "?"} -> ${result.zoomAfter ?? "?"}`,
      )
      .join("; "),
  );
  const bad = results.filter(
    (result) =>
      result.draws === 0 ||
      result.minScale < 0.99 ||
      result.maxScale > 1.01 ||
      (result.minSize !== null && result.minSize < 7) ||
      (result.maxSize !== null && result.maxSize > 17.5),
  );
  walk.check(
    "markers keep their size while zooming",
    bad.length === 0,
    results
      .map(
        (result) =>
          `${result.gesture}: ${result.draws} draws, marker ${result.minSize?.toFixed(1) ?? "-"}-${result.maxSize?.toFixed(1) ?? "-"}px, canvas scale ${result.minScale.toFixed(2)}-${result.maxScale.toFixed(2)}`,
      )
      .join("; "),
    results,
  );
  const aligned = await alignment(walk.page);
  walk.check(
    "pin tap targets sit on drawn markers after zooming",
    aligned.checked > 0 && aligned.misses / aligned.checked <= 0.05,
    `${aligned.misses} of ${aligned.checked} visible pins have no marker under their center`,
    aligned,
  );
}

/** Two-finger pinch held through 15 moves, then released, as iOS delivers touches. */
export async function heldPinch(walk: Walk, from: number, to: number) {
  const box = await walk.page.locator(".yard-map").boundingBox();
  if (!box) throw new Error("The map has no box to pinch.");
  const cdp = await walk.context.newCDPSession(walk.page);
  const cx = box.x + box.width * 0.55;
  const cy = box.y + box.height / 2;
  const touch = (
    type: "touchStart" | "touchMove" | "touchEnd",
    distance: number,
  ) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        type === "touchEnd"
          ? []
          : [
              { x: cx - distance, y: cy, id: 0 },
              { x: cx + distance, y: cy, id: 1 },
            ],
    });
  await touch("touchStart", from);
  for (let i = 1; i <= 15; i += 1) {
    await touch("touchMove", from + ((to - from) * i) / 15);
    await walk.page.waitForTimeout(20);
  }
  await walk.page.waitForTimeout(300);
  await touch("touchEnd", 0);
  await cdp.detach();
}

export async function wheelZoom(walk: Walk, deltaY: number) {
  const box = await walk.page.locator(".yard-map").boundingBox();
  if (!box) throw new Error("The map has no box to scroll over.");
  await walk.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await walk.page.mouse.wheel(0, deltaY);
}
