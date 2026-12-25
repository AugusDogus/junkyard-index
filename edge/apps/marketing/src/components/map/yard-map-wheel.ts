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
} as const;
