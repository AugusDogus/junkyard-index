import { calculateDistance } from "./utils";

type Location = { lat: number; lng: number; path: { href: string } };

export function nearbyYards<Yard extends Location>(
  yard: Location,
  directory: readonly Yard[],
) {
  return directory
    .filter((other) => other.path.href !== yard.path.href)
    .map((other) => ({
      yard: other,
      miles: calculateDistance(yard.lat, yard.lng, other.lat, other.lng),
    }))
    .sort((a, b) => a.miles - b.miles)
    .slice(0, 6);
}
