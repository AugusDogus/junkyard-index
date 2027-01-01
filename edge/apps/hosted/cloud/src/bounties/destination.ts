import { milesBetween } from "@junkyard-index/inventory/distance";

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

export const PICKUP_RADIUS_MILES = 75;

export function normalizeYardText(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

interface PickupDestination {
  readonly destinationLat: number | null;
  readonly destinationLng: number | null;
  readonly destinationState: string | null;
  readonly preferredYard: string | null;
}

export function inPickupArea(
  destination: PickupDestination,
  yard: {
    readonly lat: number | null;
    readonly lng: number | null;
    readonly locationName: string;
    readonly stateAbbr: string;
  },
  radiusMiles: number,
): boolean {
  const { destinationLat, destinationLng, destinationState, preferredYard } = destination;
  const { lat, lng } = yard;

  if (destinationLat === null || destinationLng === null || lat === null || lng === null) {
    const state = destinationState?.trim().toUpperCase();

    if (state && state === yard.stateAbbr.trim().toUpperCase()) return true;
  } else if (
    milesBetween({ lat: destinationLat, lng: destinationLng }, { lat, lng }) <= radiusMiles
  ) {
    return true;
  }

  // A buyer can name a specific pickup yard. A chain name alone cannot qualify other branches.
  const preferred = normalizeYardText(preferredYard ?? "");

  return preferred.length >= 4 && preferred === normalizeYardText(yard.locationName);
}
