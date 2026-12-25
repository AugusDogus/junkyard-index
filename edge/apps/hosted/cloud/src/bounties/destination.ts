/**
 * What anyone but the buyer and the accepted puller may learn about where a part is going. A distance
 * to the exact point, asked for from a few places, would locate it, so distances use the rough one.
 */
export const roughDestination = (state: string | null, zip: string) =>
  state ?? zip.slice(0, 3) + "xx";

/** The nearest half degree: up to about 23 miles from the exact point. */
export const roughDegrees = (degrees: number | null) =>
  degrees === null ? null : Math.round(degrees * 2) / 2;
