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

/**
 * The road-sign distance from `location` to `yard`: whole miles, tenths
 * under ten, "<1 mi" next door. None without both locations.
 */
export function formatYardDistance(
  location: YardLocation | null,
  yard: { lat: number | null; lng: number | null },
): string | null {
  if (!location || !hasFiniteCoordinates(location) || !hasFiniteCoordinates(yard)) return null;
  const miles = milesBetween(location, yard);

  if (miles < 1) return "<1 mi";

  return `${miles < 10 ? miles.toFixed(1) : Math.round(miles).toLocaleString("en-US")} mi`;
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * Whether a yard matches the directory filter: every word of `query` starts
 * a word of the yard's name, city, state or source, so "TX" finds Texas and
 * "LKQ" the chain without matching inside other words. An empty query
 * matches every yard.
 */
export function matchesYardFilter(
  yard: { name: string; city: string; state: string; source: string },
  query: string,
): boolean {
  const wanted = words(query);

  if (wanted.length === 0) return true;
  const haystack = words(`${yard.name} ${yard.city} ${yard.state} ${yard.source}`);

  return wanted.every((word) => haystack.some((candidate) => candidate.startsWith(word)));
}
