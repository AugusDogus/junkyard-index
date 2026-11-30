import { YardAddress } from "./yard-address";
import { isIngestionSource } from "./ingestion-source";
import { YardService } from "./yard-service";
import { YardName } from "./yard-name";
import { Yard } from "./yard";
import { resolveYardWebsite } from "./yard-website";

type InventoryYard = {
  source: string;
  code: string;
  name: string;
  city: string;
  state: string;
  lat: number;
  lng: number;
  inventoryUrl?: string | null;
};

type YardMetadata = Omit<Yard, "source" | "code">;

/** What the directions links route to: the yard's name and street address. */
export type YardDestination = {
  name: string;
  address: string | null;
  city: string;
  state: string;
  postalCode?: string | null;
};

/** Google Maps directions to the yard; opens the Google Maps app when installed. */
export function googleDirectionsUrl(yard: YardDestination): string {
  const destination = [
    yard.name,
    yard.address,
    yard.city,
    yard.state,
    yard.postalCode,
  ]
    .filter(Boolean)
    .join(", ");
  return `https://www.google.com/maps/dir/?${new URLSearchParams({ api: "1", destination })}`;
}

/**
 * Apple Maps directions to the yard: `daddr` is where to route (the street
 * address, or the name and city when the street is unknown) and `q` labels it.
 */
export function appleMapsUrl(yard: YardDestination): string {
  const daddr = (
    yard.address
      ? [yard.address, yard.city, yard.state, yard.postalCode]
      : [yard.name, yard.city, yard.state]
  )
    .filter(Boolean)
    .join(", ");
  return `https://maps.apple.com/?${new URLSearchParams({ daddr, q: yard.name })}`;
}

export function getYardDetails(
  yard: InventoryYard,
  metadata: YardMetadata | null,
) {
  const name = YardName.resolve({
    ...yard,
    name: metadata?.name ?? yard.name,
    city: metadata?.city ?? yard.city,
    operator: metadata?.operator,
  });
  const city = metadata?.city ?? yard.city;
  const state = metadata?.state ?? yard.state;
  const coordinates = Yard.coordinates(
    metadata?.lat ?? null,
    metadata?.lng ?? null,
  );
  const { address, postalCode } = YardAddress.normalize({
    address: metadata?.address ?? null,
    city,
    state,
    postalCode: metadata?.postalCode,
  });
  const destination = { name, address, city, state, postalCode };
  return {
    service: isIngestionSource(yard.source)
      ? YardService.resolve(yard.source, yard.code)
      : ({
          kind: "unknown",
          reason: "Unrecognized inventory source.",
        } satisfies YardService),
    name,
    city,
    state,
    lat: coordinates.lat ?? yard.lat,
    lng: coordinates.lng ?? yard.lng,
    operator: metadata?.operator ?? null,
    address,
    postalCode,
    website: resolveYardWebsite({
      ...yard,
      name,
      state,
      operator: metadata?.operator,
      websiteUrl: metadata?.websiteUrl,
    }),
    phone: metadata?.phone ?? null,
    email: metadata?.email ?? null,
    mapsUrl: googleDirectionsUrl(destination),
    appleMapsUrl: appleMapsUrl(destination),
  };
}
