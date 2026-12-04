export interface CanonicalVehicle {
  vin: string;
  source:
    | "central"
    | "aviation"
    | "scotts"
    | "jimsimport"
    | "oem"
    | "denton"
    | "six03"
    | "citymotors";
  year: number;
  make: string;
  model: string;
  sourceMake?: string | null;
  sourceModel?: string | null;
  color: string | null;
  stockNumber: string | null;
  imageUrl: string | null;
  availableDate: string | null;
  locationCode: string;
  locationName: string;
  locationCity: string;
  state: string;
  stateAbbr: string;
  lat: number;
  lng: number;
  section: string | null;
  row: string | null;
  space: string | null;
  detailsUrl: string | null;
  partsUrl: string | null;
  pricesUrl: string | null;
  engine: string | null;
  trim: string | null;
  transmission: string | null;
}

export type ConnectorChunkAccounting = {
  recordsProcessed: number;
  recordsExcluded: number;
  recordsRejected: number;
  duplicateVehicles: number;
};

export const SourceValidationPolicy = {
  maximumRejectionRatio: 0.1,
  maximumDuplicateRatio: 0.25,
  minimumPreviousRunRatio: 0.5,
} as const;
