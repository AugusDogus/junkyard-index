import {
  projectYardLocation,
  unprojectYardLocation,
  type YardMapView,
} from "./yard-map-projection.ts";

// Pigeon's own scale, so one notch of a mouse wheel moves as far as it always has.
const PIXELS_PER_LEVEL = 150;

// Fast enough to follow a pinch, slow enough that a flick stays near its region.
const LEVELS_PER_MS = 0.006;
const MAX_PENDING = 1;

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** Zoom the visitor asked for with the wheel or trackpad and has not seen yet. */
export const YardMapWheel = {
  add: (pending: number, deltaY: number) => clamp(pending - deltaY / PIXELS_PER_LEVEL, MAX_PENDING),
  /** The part of `pending` to show in a frame that took `elapsed` ms. */
  step: (pending: number, elapsed: number) => clamp(pending, LEVELS_PER_MS * elapsed),
  /**
   * `view` at `zoom`, with the place now drawn `from` the middle of the map drawn
   * `to` it. `from` is in map pixels before any CSS scaling, `to` in screen pixels.
   */
  around(
    view: YardMapView,
    zoom: number,
    from: { readonly x: number; readonly y: number },
    to: { readonly x: number; readonly y: number },
  ): YardMapView {
    const [lat, lng] = view.center;
    const center = projectYardLocation({ lat, lng });
    // Locations project to pixels at zoom 2.
    const before = 2 ** (view.zoom - 2);
    const after = 2 ** (zoom - 2);

    return {
      center: unprojectYardLocation(
        center.x + from.x / before - to.x / after,
        center.y + from.y / before - to.y / after,
      ),
      zoom,
    };
  },
} as const;
