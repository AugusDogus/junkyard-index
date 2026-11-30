import type { MapYard } from "./yard-map-data.ts";

export function googleDirectionsUrl(yard: MapYard): string {
  const destination = [yard.name, yard.address, yard.city, yard.state].filter(Boolean).join(", ");

  return `https://www.google.com/maps/dir/?${new URLSearchParams({ api: "1", destination })}`;
}

/**
 * Apple Maps directions to the yard: `daddr` is where to route (the street
 * address, or the name and city when the street is unknown) and `q` labels it.
 */
export function appleMapsUrl(yard: MapYard): string {
  const daddr = (
    yard.address ? [yard.address, yard.city, yard.state] : [yard.name, yard.city, yard.state]
  )
    .filter(Boolean)
    .join(", ");

  return `https://maps.apple.com/?${new URLSearchParams({ daddr, q: yard.name })}`;
}
