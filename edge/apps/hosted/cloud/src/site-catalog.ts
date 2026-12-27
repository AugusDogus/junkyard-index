import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { readSiteCarPages } from "./site-car-pages.ts";
import { readSiteYards } from "./site-yards.ts";
import { landingInventory } from "./landing-inventory.ts";
import { readSourcePublicationFacts } from "./search-visibility.ts";
import { readSiteDirectoryPages } from "./site-directory-pages.ts";
import { readSiteCarSitemap } from "./site-car-sitemap.ts";
import { SqlClient } from "effect/sql";
import { Clock, Effect } from "effect";

export const readSiteCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

      const now = yield* Clock.currentTimeMillis;
      const visibility = yield* readSourcePublicationFacts(now);
      const excluded = [...visibility.hidden, "upullitne", "brandywine"];
      const yards = yield* readSiteYards(excluded, visibility.hiddenYards);
      const facts = yield* readSiteDirectoryPages(visibility, yards);
      const dates = new Map(visibility.publications.map((p) => [p.source, p.publishedAt]));

      const inventory = yield* landingInventory(
        yards,
        excluded,
        dates,
        now,
        visibility.hiddenYards,
      );

      const toLinks = (groups: typeof ChainPages.Type, prefix: string) =>
        groups.map(({ name, slug, yards }) => ({
          name,
          href: prefix + slug,
          yards: yards.length,
        }));

      return {
        generatedAt: now,
        ...facts,
        ...(yield* readSiteCarPages(visibility, yards)),
        carSitemap: yield* readSiteCarSitemap(new Set(excluded), visibility.hiddenYardKeys),
        landing: {
          ...inventory,
          regions: toLinks(facts.regions.regions, "/junkyards/"),
          chains: toLinks(facts.chains, "/chains/"),
        },
      };
    }),
  );
});
