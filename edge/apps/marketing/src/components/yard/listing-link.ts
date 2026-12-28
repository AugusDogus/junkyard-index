import type { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";

export interface YardListingLink {
  readonly href: string;
  readonly label: string;
  readonly explanation?: string;
}

/** A row has no room for search instructions, so it links only to an inventory destination. */
export function listingLink(vehicle: {
  source: IngestionSource;
  detailsUrl: string | null;
  stockNumber?: string | null | undefined;
}): YardListingLink | null {
  const destination = VehicleDestination.resolve(vehicle);

  if (destination.kind !== "inventory") return null;

  return {
    href: destination.href,
    label: destination.label,
    ...(destination.explanation ? { explanation: destination.explanation } : undefined),
  };
}
