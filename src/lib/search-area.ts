import { z } from "zod";
import { SearchRadius } from "./search-radius";

const schema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  radiusMiles: z.union([
    z.literal(25),
    z.literal(50),
    z.literal(100),
    z.literal(250),
    z.literal(500),
  ]),
});
export type SearchArea = z.infer<typeof schema>;

function params(area: SearchArea | undefined) {
  return area
    ? {
        aroundLatLng: `${area.lat}, ${area.lng}`,
        aroundRadius: SearchRadius.meters(area.radiusMiles),
      }
    : {};
}

export const SearchArea = { schema, params } as const;
