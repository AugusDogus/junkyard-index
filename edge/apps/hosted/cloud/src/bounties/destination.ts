/**
 * What anyone but the buyer and the accepted puller may learn about where a part is going. A distance
 * to the exact point, asked for from a few places, would locate it, so distances use the rough one.
 */
export const roughZip = (zip: string) => zip.slice(0, 3) + "xx";

/**
 * The furthest a rough point can be from the exact one, with whole-mile rounding. A distance filter
 * adds it, because showing a bounty slightly out of range is better than hiding one inside it.
 */
export const ROUGH_ERROR_MILES = 25;

/** The nearest half degree. */
export const roughDegrees = (degrees: number | null) =>
  degrees === null ? null : Math.round(degrees * 2) / 2;
