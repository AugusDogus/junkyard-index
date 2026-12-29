import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import type { CityGroup } from "@junkyard-index/inventory/city-directory";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";

type Region = (typeof RegionPages.Type)["regions"][number];

/** A page rendered on request, and the data its template needs. */
export type SitePage =
  | { kind: "directory"; pages: typeof RegionPages.Type; chains: typeof ChainPages.Type }
  | { kind: "region"; region: Region }
  | {
      kind: "city";
      region: Region;
      city: CityGroup<Region["yards"][number]>;
      otherCities: readonly { name: string; href: string; yards: number; vehicles: number }[];
    }
  | { kind: "chains"; chains: typeof ChainPages.Type }
  | { kind: "chain"; chain: (typeof ChainPages.Type)[number] };
