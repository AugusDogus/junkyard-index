import type { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import type { CityGroup } from "@junkyard-index/inventory/city-directory";
import type { LandingPage, MapYard } from "@junkyard-index/inventory/landing-page";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";
import type { Art } from "../components/stand-in/page-art.ts";
import type { CommonModelLink, MakePage } from "./make-catalog.ts";
import type { ModelPage } from "./model-catalog.ts";

type Region = (typeof RegionPages.Type)["regions"][number];

/** A page rendered on request, and the data its template needs. */
export type SitePage =
  | {
      kind: "landing";
      inventory: typeof LandingPage.Type;
      topModels: readonly CommonModelLink[];
    }
  | { kind: "map"; yards: readonly MapYard[] }
  | { kind: "pricing"; regions: typeof RegionPages.Type | null }
  | { kind: "directory"; pages: typeof RegionPages.Type; chains: typeof ChainPages.Type }
  | { kind: "region"; region: Region }
  | {
      kind: "city";
      region: Region;
      city: CityGroup<Region["yards"][number]>;
      otherCities: readonly { name: string; href: string; yards: number; vehicles: number }[];
    }
  | { kind: "chains"; chains: typeof ChainPages.Type }
  | { kind: "chain"; chain: (typeof ChainPages.Type)[number] }
  | { kind: "cars"; board: typeof MakeBoard.Type; topModels: readonly CommonModelLink[] }
  | { kind: "make"; page: MakePage }
  | { kind: "model"; page: ModelPage; now: number; art: Art };
