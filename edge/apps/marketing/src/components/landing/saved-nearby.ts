import { SearchUrl } from "@junkyard-index/search/url";
import {
  hasFiniteCoordinates,
  LOCATION_PREFERENCE_STORAGE_KEY,
  parseStoredLocationPreference,
} from "../map/map-location.ts";

/** New arrivals around the visitor's saved ZIP, or null without one. */
export function savedNearby(): string | null {
  const saved = parseStoredLocationPreference(
    window.localStorage.getItem(LOCATION_PREFERENCE_STORAGE_KEY) ?? "",
  );

  if (saved?.mode !== "zip" || !hasFiniteCoordinates(saved)) return null;

  return SearchUrl.format("/search", {
    arrivalWindow: "7d",
    radius: 50,
    area: saved,
    yardTypes: ["self_service"],
  });
}
