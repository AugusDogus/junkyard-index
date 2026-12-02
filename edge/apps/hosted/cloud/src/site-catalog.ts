import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { readSiteCarPages } from "./site-car-pages.ts";
import { readSiteYards } from "./site-yards.ts";
import { landingInventory } from "./landing-inventory.ts";
import { readSourcePublicationFacts } from "./search-visibility.ts";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { readSiteCarSitemap } from "./site-car-sitemap.ts";
import { SqlClient } from "effect/sql";
import { Clock, Effect, Schema } from "effect";

export const readSiteCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

      const [facts] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            chains: ChainPages,
            regions: RegionPages,
          }),
        ]),
      )(
        yield* sql`SELECT d.chain_pages AS chains,h.region_pages AS regions FROM inventory.directory_sitemap d
        JOIN inventory.directory_sitemap h ON h.kind='hubs' WHERE d.kind='chains'`,
      );

      const now = yield* Clock.currentTimeMillis;
      const visibility = yield* readSourcePublicationFacts(now);
      const excluded = [...visibility.hidden, "upullitne", "brandywine"];
      const yards = yield* readSiteYards(excluded);
      const dates = new Map(visibility.publications.map((p) => [p.source, p.publishedAt]));
      const inventory = yield* landingInventory(yards, excluded, dates, now);

      const toLinks = (groups: typeof ChainPages.Type, prefix: string) =>
        groups.map(({ name, slug, yards }) => ({
          name,
          href: prefix + slug,
          yards: yards.length,
        }));

      return {
        ...facts,
        ...(yield* readSiteCarPages(visibility, yards)),
        carSitemap: yield* readSiteCarSitemap(new Set(excluded)),
        landing: {
          ...inventory,
          regions: toLinks(facts.regions.regions, "/junkyards/"),
          chains: toLinks(facts.chains, "/chains/"),
        },
      };
    }),
  );
});
