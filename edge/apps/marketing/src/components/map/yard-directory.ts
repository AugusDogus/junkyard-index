import { hasFiniteCoordinates } from "./map-location.ts";
import { milesBetween } from "@junkyard-index/inventory/distance";

export type YardLocation = { lat: number; lng: number };

/** Missing coordinates sort last; equal distances keep the directory order. */
export function sortYardsByDistance<
  Yard extends {
    lat: number | null;
    lng: number | null;
  },
>(yards: readonly Yard[], location: YardLocation | null): Yard[] {
  if (!location || !hasFiniteCoordinates(location)) return [...yards];

  return yards
    .map((yard) => ({
      yard,
      distance: hasFiniteCoordinates(yard) ? milesBetween(location, yard) : Infinity,
    }))
    .sort((a, b) => a.distance - b.distance)
    .map(({ yard }) => yard);
}
