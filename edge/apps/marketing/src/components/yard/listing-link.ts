import type { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";

/** A row has no room for search instructions, so it links only to a vehicle's own listing. */
export function listingLink(vehicle: { source: IngestionSource; detailsUrl: string | null }) {
  const destination = VehicleDestination.resolve(vehicle);

  return destination.kind === "inventory" ? destination.href : null;
}
