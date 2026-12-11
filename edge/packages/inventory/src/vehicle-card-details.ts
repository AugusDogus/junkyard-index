import { milesBetween } from "./distance.ts";
import type { SearchCard } from "./search-card.ts";

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();

  return trimmed && !/^(unknown|n\/?a|-)$/i.test(trimmed) ? trimmed : null;
}

function position(vehicle: Pick<SearchCard, "section" | "row" | "space">): string {
  return [
    ["Section", vehicle.section],
    ["Row", vehicle.row],
    ["Space", vehicle.space],
  ]
    .flatMap(([label, value]) => {
      const detail = text(value);

      // Yards without row numbers export row 0; it is not a place to look.
      if (label === "Row" && detail && /^0+$/.test(detail)) return [];

      return detail ? [`${label} ${detail}`] : [];
    })
    .join(" · ");
}

function miles(distance: number | null): string | null {
  if (distance === null || !Number.isFinite(distance) || distance < 0) return null;

  if (distance > 0 && distance < 1) return "<1 mi";

  return `${Math.round(distance).toLocaleString("en-US")} mi`;
}

function distance(card: SearchCard, origin: { lat: number; lng: number } | null) {
  if (card._rankingInfo)
    return (card._rankingInfo.geoDistance * (card._rankingInfo.geoPrecision ?? 1)) / 1609.344;

  return origin ? milesBetween(origin, card._geoloc) : null;
}

export const VehicleCardDetails = { text, position, miles, distance } as const;
