import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import type { CityGroup } from "@junkyard-index/inventory/city-directory";
import type { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";
import { count, date, plural } from "./inventory-format.ts";

function formatPreviewList(items: readonly string[]): string {
  if (items.length === 0) return "";

  if (items.length === 1) return `, including ${items[0]}`;

  if (items.length === 2) return `, including ${items[0]} and ${items[1]}`;

  return `, including ${items[0]}, ${items[1]}, and ${items[2]}`;
}

function topCities(yards: readonly { readonly city: string }[], limit = 3): string[] {
  const seen = new Set<string>();
  const cities: string[] = [];

  for (const yard of yards) {
    const city = yard.city.trim();

    if (!city) continue;
    const key = city.toLowerCase();

    if (seen.has(key)) continue;
    seen.add(key);
    cities.push(city);

    if (cities.length >= limit) break;
  }

  return cities;
}

export function describeRegion(region: (typeof RegionPages.Type)["regions"][number]) {
  const { yards } = region;
  const vehicles = yards.reduce((total, yard) => total + yard.count, 0);
  const ranked = yards.toSorted((a, b) => b.count - a.count);
  const cities = formatPreviewList(topCities(ranked));

  const title = `Junkyards in ${region.name}: ${plural(yards.length, "Yard", "Yards")}, ${count(vehicles)} Live Vehicles`;

  const weekly = region.weekly > 0 ? ` (${count(region.weekly)} new this week)` : "";

  const description = `Search ${count(vehicles)} live vehicles at ${plural(yards.length, "salvage yard", "salvage yards")} in ${region.name}${weekly}${cities}. Browse VINs, arrival dates, and yard rows daily.`;

  return { title, description, vehicles, ranked };
}

type RegionYard = (typeof RegionPages.Type)["regions"][number]["yards"][number];

export function describeCity(city: CityGroup<RegionYard>) {
  const ranked = city.yards.toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const place = city.state ? `${city.name}, ${city.state}` : city.name;
  const featured = formatPreviewList(ranked.slice(0, 3).map((yard) => yard.name));

  const title = `Junkyards in ${place}: ${plural(ranked.length, "Yard", "Yards")}, ${count(city.vehicles)} Live Vehicles`;

  const description = `Search ${count(city.vehicles)} live vehicles across ${plural(ranked.length, "salvage yard", "salvage yards")} in ${place}${featured}. Browse VINs, arrival dates, and yard rows daily.`;

  return { title, description, place, ranked };
}

export function describeRegionDirectory(pages: typeof RegionPages.Type) {
  const regionRows = pages.regions
    .map((region) => ({
      region,
      vehicles: region.yards.reduce((total, yard) => total + yard.count, 0),
    }))
    .sort((a, b) => b.vehicles - a.vehicles);

  const totalYards = pages.regions.reduce((total, region) => total + region.yards.length, 0);
  const vehicles = regionRows.reduce((total, row) => total + row.vehicles, 0);

  const title = `${plural(totalYards, "Junkyard", "Junkyards")} with Live Inventory (${plural(vehicles, "Vehicle", "Vehicles")})`;

  const description = `Browse ${count(totalYards)} self-service and full-service salvage ${totalYards === 1 ? "yard" : "yards"} across ${plural(pages.regions.length, "state or province", "states and provinces")} listing ${plural(vehicles, "live vehicle", "live vehicles")}, checked daily.`;

  return { title, description, regionRows, totalYards, vehicles };
}

export function describeChain(chain: (typeof ChainPages.Type)[number], regionsLabel: string) {
  const vehicles = chain.yards.reduce((sum, yard) => sum + yard.count, 0);
  const ranked = chain.yards.toSorted((a, b) => b.count - a.count);
  const cities = formatPreviewList(topCities(ranked));

  const title = `${chain.name} Inventory: ${count(vehicles)} Live Vehicles (${plural(chain.yards.length, "Yard", "Yards")})`;

  const updated = chain.latest === null ? "" : ` Updated ${date(chain.latest)}.`;

  const description = `Search ${count(vehicles)} live vehicles across ${plural(chain.yards.length, `${chain.name} salvage yard`, `${chain.name} salvage yards`)} in ${regionsLabel}${cities}. Browse VINs, arrival dates, and yard rows daily.${updated}`;

  return { title, description, vehicles, ranked };
}

const CHAIN_SOURCE_OVERRIDES = new Map<string, string>([["lkq-pick-your-part", "pyp"]]);
const MAX_CHAIN_SEARCH_YARDS = 100;

export function chainSearchHref(chain: {
  readonly slug: string;
  readonly yards: readonly { readonly name: string }[];
}): string {
  const params = new URLSearchParams();
  const source = CHAIN_SOURCE_OVERRIDES.get(chain.slug);

  if (source) {
    params.append("sources[]", source);
  } else {
    const seen = new Set<string>();

    for (const yard of chain.yards) {
      const name = yard.name.trim();

      if (!name) continue;
      const key = name.toLowerCase();

      if (seen.has(key)) continue;
      seen.add(key);
      params.append("yards[]", name);

      if (seen.size >= MAX_CHAIN_SEARCH_YARDS) break;
    }
  }

  params.set("yardTypes[]", "all");

  return "/search?" + params.toString();
}

export function describeChainDirectory(chains: typeof ChainPages.Type) {
  const totalYards = chains.reduce((sum, chain) => sum + chain.yards.length, 0);

  const totalVehicles = chains.reduce(
    (sum, chain) => sum + chain.yards.reduce((yardSum, yard) => yardSum + yard.count, 0),
    0,
  );

  const featured = formatPreviewList(chains.slice(0, 3).map((chain) => chain.name));

  const title = `${plural(chains.length, "Junkyard Chain", "Junkyard Chains")} with Live Inventory (${count(totalVehicles)} Vehicles)`;

  const description = `Browse ${plural(chains.length, "salvage yard chain", "salvage yard chains")} across ${plural(totalYards, "location", "locations")} listing ${plural(totalVehicles, "live vehicle", "live vehicles")}${featured}. Updated daily with VINs and arrival dates.`;

  return { title, description, totalYards, totalVehicles };
}

export function describeCarBoard(board: typeof MakeBoard.Type) {
  const totalVehicles = board.reduce((sum, make) => sum + make.count, 0);
  const featured = formatPreviewList(board.slice(0, 3).map((make) => make.name));

  const title =
    totalVehicles > 0
      ? `Junkyard Inventory by Make: ${count(totalVehicles)} Live Vehicles`
      : "Junkyard Inventory by Make";

  const description =
    totalVehicles > 0
      ? `Browse ${count(totalVehicles)} live salvage yard vehicles across ${plural(board.length, "make", "makes")}${featured}. See counts by model, VINs, arrival dates, and yard locations daily.`
      : "Every make in the salvage yards we track, with live counts by model and a page listing the yards that have each one.";

  return { title, description, totalVehicles };
}
