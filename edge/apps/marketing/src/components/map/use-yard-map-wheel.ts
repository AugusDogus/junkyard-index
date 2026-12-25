import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { YardMapView } from "./yard-map-projection.ts";
import { YardMapWheel } from "./yard-map-wheel.ts";

/**
 * Zoom around the pointer by all of a wheel or trackpad gesture. Pigeon would
 * use one event every 300 ms and drop the rest. Unless `enabled`, or Ctrl or ⌘
 * is held as a trackpad pinch does, Pigeon still gets the event, so the page
 * scrolls and the hint shows.
 */
export function useYardMapWheel(
  frameRef: RefObject<HTMLElement | null>,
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
    const frame = frameRef.current;
    const map = frame?.parentElement;

    if (!frame || !map) return;
    let pending = 0;
    let shownAt: number | null = null;
    let request: number | undefined;
    let pointer = { x: 0, y: 0 };

    const fromMiddle = (element: HTMLElement) => {
      const box = element.getBoundingClientRect();

      return {
        x: pointer.x - box.left - box.width / 2,
        y: pointer.y - box.top - box.height / 2,
        scale: box.width / element.offsetWidth,
      };
    };

    const show = (now: number) => {
      const { view, onView } = context.current;
      const step = YardMapWheel.step(pending, shownAt === null ? 16 : Math.min(now - shownAt, 100));
      const zoom = Math.max(1, Math.min(18, view.zoom + step));

      if (zoom === view.zoom) pending = 0;
      else {
        pending -= step;
        // CSS fits the overview to the screen. The first zoom ends that.
        const { x, y, scale } = fromMiddle(frame);

        const next = YardMapWheel.around(
          view,
          zoom,
          { x: x / scale, y: y / scale },
          fromMiddle(map),
        );

        // The next frame starts from this view, so it has to be in place by then.
        flushSync(() => onView(next));
      }

      request = Math.abs(pending) > 0.0001 ? requestAnimationFrame(show) : undefined;
      shownAt = request === undefined ? null : now;
    };

    const onWheel = (event: WheelEvent) => {
      if (!context.current.enabled && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();

      // Pigeon owns the view while a button drags it.
      if (event.buttons !== 0) return;
      pointer = { x: event.clientX, y: event.clientY };
      pending = YardMapWheel.add(pending, event.deltaY);
      request ??= requestAnimationFrame(show);
    };

    frame.addEventListener("wheel", onWheel, { capture: true, passive: false });

    return () => {
      frame.removeEventListener("wheel", onWheel, { capture: true });

      if (request !== undefined) cancelAnimationFrame(request);
    };
  }, [frameRef]);
}
