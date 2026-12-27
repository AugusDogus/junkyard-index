import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";

const GeoRegionCode = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,4}$/u));

const GeoProofRegion = Schema.Struct({
  code: GeoRegionCode,
  name: Schema.NonEmptyString,
  yards: Schema.Natural,
  vehicles: Schema.Natural,
  weekly: Schema.Natural,
});

export const GeoProofCatalog = Schema.Struct({
  totalYards: Schema.Natural,
  totalVehicles: Schema.Natural,
  totalWeekly: Schema.Natural,
  regions: Schema.Array(GeoProofRegion),
});

export type GeoProofCatalog = typeof GeoProofCatalog.Type;

const HIGH_DENSITY_MIN_YARDS = 3;

export function buildGeoProofCatalogFromEnv(rawRegionPages: string | undefined): GeoProofCatalog {
  if (rawRegionPages === undefined) {
    return {
      totalYards: 0,
      totalVehicles: 0,
      totalWeekly: 0,
      regions: [],
    };
  }

  const directory = Schema.decodeUnknownSync(Schema.fromJsonString(RegionPages))(rawRegionPages);

  const regions: {
    readonly code: string;
    readonly name: string;
    readonly yards: number;
    readonly vehicles: number;
    readonly weekly: number;
  }[] = [];

  let totalYards = 0;
  let totalVehicles = 0;
  let totalWeekly = 0;

  for (const region of directory.regions) {
    const code = region.yards[0]?.state?.trim().toUpperCase();
    const yards = region.yards.length;
    const vehicles = region.yards.reduce((sum, yard) => sum + yard.count, 0);
    const weekly = region.weekly;

    totalYards += yards;
    totalVehicles += vehicles;
    totalWeekly += weekly;

    if (code && /^[A-Z0-9]{1,4}$/u.test(code)) {
      regions.push({
        code,
        name: region.name,
        yards,
        vehicles,
        weekly,
      });
    }
  }

  return {
    totalYards,
    totalVehicles,
    totalWeekly,
    regions,
  };
}

export interface PricingProofHeadline {
  readonly headline: string;
  readonly geo: string;
}

export function pricingProofHeadline(
  catalog: GeoProofCatalog | null | undefined,
  regionCode?: string | null,
): PricingProofHeadline {
  const normalized = regionCode?.trim().toUpperCase();

  const local =
    catalog && normalized
      ? catalog.regions.find(
          (entry) => entry.code === normalized && entry.yards >= HIGH_DENSITY_MIN_YARDS,
        )
      : undefined;

  if (local) {
    const headline =
      local.weekly > 0
        ? `${local.yards.toLocaleString("en-US")} yards and ${local.weekly.toLocaleString("en-US")} new cars this week in ${local.name}.`
        : `${local.yards.toLocaleString("en-US")} yards and ${local.vehicles.toLocaleString("en-US")} cars in stock in ${local.name}.`;

    return { headline, geo: local.code };
  }

  if (catalog && catalog.totalYards > 0) {
    const headline =
      catalog.totalWeekly > 0
        ? `${catalog.totalYards.toLocaleString("en-US")} yards and ${catalog.totalWeekly.toLocaleString("en-US")} new cars this week across North America.`
        : `${catalog.totalYards.toLocaleString("en-US")} yards and ${catalog.totalVehicles.toLocaleString("en-US")} cars in stock across North America, updated daily.`;

    return { headline, geo: "national" };
  }

  return {
    headline: "Live salvage yard inventory across self-service and regional yards, updated daily.",
    geo: "national",
  };
}
