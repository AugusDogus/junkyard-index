import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { Map as TileMap } from "pigeon-maps";
import type { YardMapView } from "./yard-map-projection.ts";
import { YardMapWheel } from "./yard-map-wheel.ts";

/**
 * Zoom around the pointer by all of a wheel or trackpad gesture. Pigeon would
 * use one event every 300 ms and drop the rest. Unless `enabled`, or Ctrl or ⌘
 * is held as a trackpad pinch does, Pigeon still gets the event, so the page
 * scrolls and the hint shows.
 */
export function useYardMapWheel(
  frame: RefObject<HTMLElement | null>,
  map: RefObject<TileMap | null>,
  latest: {
    readonly enabled: boolean;
    readonly view: YardMapView;
    readonly onView: (view: YardMapView) => void;
  },
) {
  const context = useRef(latest);
  useLayoutEffect(() => {
    context.current = latest;
  });

  useEffect(() => {
    const element = frame.current;

    if (!element) return;
    let pending = 0;
    let shownAt: number | null = null;
    let request: number | undefined;
    let pointer = { x: 0, y: 0 };

    const show = (now: number) => {
      const { view, onView } = context.current;
      const step = YardMapWheel.step(pending, shownAt === null ? 16 : Math.min(now - shownAt, 100));
      const zoom = Math.max(1, Math.min(18, view.zoom + step));
      // The place under the pointer stays there.
      const shift = 1 - 2 ** (view.zoom - zoom);
      const { width, height } = element.getBoundingClientRect();

      const center = map.current?.pixelToLatLng([
        width / 2 + pointer.x * shift,
        height / 2 + pointer.y * shift,
      ]);

      pending = zoom === view.zoom ? 0 : pending - step;

      // The next frame starts from this view, so it has to be in place by then.
      if (center && zoom !== view.zoom) flushSync(() => onView({ center, zoom }));
      shownAt = now;
      request = Math.abs(pending) > 0.0001 ? requestAnimationFrame(show) : undefined;

      if (request === undefined) shownAt = null;
    };

    const onWheel = (event: WheelEvent) => {
      if (!context.current.enabled && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const box = element.getBoundingClientRect();

      pointer = {
        x: event.clientX - box.left - box.width / 2,
        y: event.clientY - box.top - box.height / 2,
      };

      pending = YardMapWheel.add(pending, event.deltaY);
      request ??= requestAnimationFrame(show);
    };

    element.addEventListener("wheel", onWheel, { capture: true, passive: false });

    return () => {
      element.removeEventListener("wheel", onWheel, { capture: true });

      if (request !== undefined) cancelAnimationFrame(request);
    };
  }, [frame, map]);
}
