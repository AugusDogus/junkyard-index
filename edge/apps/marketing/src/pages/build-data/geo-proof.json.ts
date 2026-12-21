import type { APIRoute } from "astro";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";

export const GET: APIRoute = () => {
  const raw = process.env.REGION_PAGES;

  if (raw === undefined) {
    return Response.json({
      totalYards: 0,
      totalVehicles: 0,
      totalWeekly: 0,
      regions: [],
    });
  }

  const directory = Schema.decodeUnknownSync(Schema.fromJsonString(RegionPages))(raw);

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

  return Response.json({
    totalYards,
    totalVehicles,
    totalWeekly,
    regions,
  });
};
