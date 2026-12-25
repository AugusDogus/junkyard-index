import { useYards } from "./home-yards.ts";
import { YardMap } from "./YardMap.tsx";

/**
 * The home page's map. Its yards come from a file, not from props, which would
 * repeat all of them in the page's HTML. Hydration waits for that file.
 */
export function HomeYardMap({
  yardsPath,
  vehicleCount,
}: {
  yardsPath: string;
  vehicleCount: number;
}) {
  return <YardMap yards={useYards(yardsPath)} vehicleCount={vehicleCount} layout="home" />;
}
