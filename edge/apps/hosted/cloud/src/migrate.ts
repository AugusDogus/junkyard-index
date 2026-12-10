import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient, PgMigrator } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { createAcceptedCensusBaseline } from "./migrations/accepted-census-baseline.ts";
import { addMakeCatalog, addMakeBoard, createCarCatalog } from "./migrations/car-catalog.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { addModelCatalog } from "./migrations/model-catalog.ts";
import { createGroupedCrawlBudget } from "./migrations/grouped-crawl-budget.ts";
import { createNativeDocument } from "./migrations/native-document.ts";
import { createCrawlBudget } from "./migrations/crawl-budget.ts";
import {
  addLegacyInventoryPaths,
  addChainPages,
  addRegionPages,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createReconciliations } from "./migrations/inventory-reconciliation.ts";

import { indexSearchFilters } from "./migrations/search-filters.ts";
import { createSearch } from "./migrations/search.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";

import { createModelDocuments } from "./migrations/model-documents.ts";
import { createBristolPairing } from "./migrations/bristol-pairing.ts";

import { createVehicleObservation } from "./migrations/vehicle-observation.ts";
import { createSourceCensus } from "./migrations/source-census.ts";

import { createRow52Day } from "./migrations/row52-day.ts";

const migrate = PgMigrator.run({
  loader: PgMigrator.fromRecord({
    "1_inventory": createInventory,
    "2_search": createSearch,
    "3_search_filters": indexSearchFilters,
    "4_car_catalog": createCarCatalog,
    "5_crawl_budget": createCrawlBudget,
    "6_directory_sitemap": createDirectorySitemaps,
    "7_inventory_reconciliation": createReconciliations,
    "8_legacy_inventory_paths": addLegacyInventoryPaths,
    "9_make_board": addMakeBoard,
    "10_chain_pages": addChainPages,
    "11_region_pages": addRegionPages,
    "12_make_catalog": addMakeCatalog,
    "13_crawler_publication": createCrawlerPublication,
    "14_accepted_census_baseline": createAcceptedCensusBaseline,
    "15_publication_clock": addPublicationClock,
    "16_yard_page_context": createYardPageContexts,
    "17_search_visibility": createSearchVisibility,
    "18_model_catalog": addModelCatalog,
    "19_model_documents": createModelDocuments,
    "20_bristol_pairing": createBristolPairing,
    "33_source_census": createSourceCensus,
    "34_grouped_crawl_budget": createGroupedCrawlBudget,
    "35_native_document": createNativeDocument,
    "42_vehicle_observation": createVehicleObservation,
    "44_row52_day": createRow52Day,
  }),
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const completed = yield* migrate.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.provide(NodeServices.layer),
    );

    yield* Effect.logInfo("Applied Postgres migrations", { completed });
  }),
);
