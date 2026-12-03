import type { CanonicalVehicle } from "./types.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import type { OemCandidate } from "./oem-record.ts";

/** Root supplies a separately reviewed physical yard point before registration. */
export interface OemLocation {
  code: string;
  name: string;
  city: string;
  lat: number;
  lng: number;
}

export type OemCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "oem";
};

export function transformOemCandidate(
  candidate: OemCandidate,
  location: OemLocation,
): OemCanonicalVehicle {
  return {
    source: "oem",
    ...candidate,
    make: normalizeCanonicalMake(candidate.make),
    locationCode: location.code,
    locationName: location.name,
    locationCity: location.city,
    state: "Ohio",
    stateAbbr: "OH",
    lat: location.lat,
    lng: location.lng,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}
