import { ChainPages, chainPages } from "@junkyard-index/inventory/chain-directory";
import { RegionPages, regionPages } from "@junkyard-index/inventory/region-directory";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readRegionArrivals } from "./region-arrivals.ts";
import type { readSourcePublicationFacts } from "./search-visibility.ts";
import type { SiteYard } from "./site-yards.ts";

export const readSiteDirectoryPages = Effect.fnUntraced(function* (
  facts: Effect.Success<ReturnType<typeof readSourcePublicationFacts>>,
  yards: readonly (typeof SiteYard.Type)[],
) {
  if (facts.acceptedAt === null) {
    const sql = yield* SqlClient.SqlClient;

    const [seed] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ chains: ChainPages, regions: RegionPages })]),
    )(
      yield* sql`SELECT d.chain_pages AS chains,h.region_pages AS regions FROM inventory.directory_sitemap d
        JOIN inventory.directory_sitemap h ON h.kind='hubs' WHERE d.kind='chains'`,
    );

    return seed;
  }

  const directory = yield* Schema.decodeUnknownEffect(YardDirectoryCapture)({ ...facts, yards });
  const arrivals = yield* readRegionArrivals;

  return {
    chains: yield* Schema.decodeUnknownEffect(ChainPages)(chainPages(directory)),
    regions: yield* Schema.decodeUnknownEffect(RegionPages)(
      regionPages({ ...directory, arrivals }, facts.hiddenYardKeys),
    ),
  };
});
