import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient, PgMigrator } from "@effect/sql-pg";
import { indexGuestPhraseFields } from "@junkyard-index/search/phrase-index";
import { Config, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "./migrations/accepted-census-baseline.ts";
import { addMakeCatalog, addMakeBoard, createCarCatalog } from "./migrations/car-catalog.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { addModelCatalog } from "./migrations/model-catalog.ts";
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
import { createSourcePause } from "./migrations/source-pause.ts";

import { createModelDocuments } from "./migrations/model-documents.ts";
import { createBristolPairing } from "./migrations/bristol-pairing.ts";
import { createAuth } from "./migrations/auth.ts";
import { createTulsaPairing } from "./migrations/tulsa-pairing.ts";
import { createAlertPreferences } from "./migrations/alert-preferences.ts";

import { createDefaultCountReceipt } from "./migrations/default-count-receipt.ts";
import { createFormInbox } from "./migrations/form-inbox.ts";

import { createAlertHandoff } from "./migrations/alert-handoff.ts";

import { createBillingHandoff } from "./migrations/billing-handoff.ts";

import { createPolarAdmission } from "./migrations/polar-admission.ts";

import { createPolarWriter } from "./migrations/polar-writer.ts";

import { recordPolarDeliveryOrder } from "./migrations/polar-delivery-order.ts";

import { createAlertInbox } from "./migrations/alert-inbox.ts";

import { createSourceCensus } from "./migrations/source-census.ts";

import { createGroupedCrawlBudget } from "./migrations/grouped-crawl-budget.ts";

import { createPullapartJointDemand } from "./migrations/pullapart-joint-demand.ts";
import { createNativeDocument } from "./migrations/native-document.ts";

import { createProviderLinkCheck } from "./migrations/provider-link-check.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { createPartsGaloreDay } from "./migrations/partsgalore-day.ts";
import { createPypCrawlLedger } from "./migrations/pyp-crawl-ledger.ts";

import { createVehicleObservation } from "./migrations/vehicle-observation.ts";

const migrations = {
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
  "21_auth": createAuth,
  "22_form_test_inbox": createFormInbox,
  "23_guest_phrase_fields": indexGuestPhraseFields,
  "24_alert_preferences": createAlertPreferences,
  "25_tulsa_pairing": createTulsaPairing,
  "26_default_count_receipt": createDefaultCountReceipt,
  "27_alert_handoff": createAlertHandoff,
  "28_billing_handoff": createBillingHandoff,
  "29_polar_admission": createPolarAdmission,
  "30_polar_writer": createPolarWriter,
  "31_polar_delivery_order": recordPolarDeliveryOrder,
  "32_alert_test_inbox": createAlertInbox,
  "33_source_census": createSourceCensus,
  "34_grouped_crawl_budget": createGroupedCrawlBudget,
  "35_native_document": createNativeDocument,
  "36_pullapart_joint_demand": createPullapartJointDemand,
  "37_provider_link_check": createProviderLinkCheck,
  "38_native_yard_directory": createNativeYardDirectory,
  "39_pyp_crawl_ledger": createPypCrawlLedger,
  "40_source_pause": createSourcePause,
  "41_partsgalore_day": createPartsGaloreDay,
  "42_vehicle_observation": createVehicleObservation,
};

// Some earlier source stacks installed only their own subset of the serving
// journal. PgMigrator starts at the largest recorded id and skips these gaps.
const completePriorJournal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [journal] = yield* sql<{
    exists: boolean;
  }>`SELECT to_regclass('effect_sql_migrations') IS NOT NULL AS exists`;

  if (!journal?.exists) return;

  yield* sql`LOCK TABLE effect_sql_migrations IN ACCESS EXCLUSIVE MODE`;

  const applied = yield* sql<{
    migration_id: number;
    name: string;
  }>`SELECT migration_id,name FROM effect_sql_migrations ORDER BY migration_id`;

  const previous = new Map(applied.map((row) => [row.migration_id, row.name]));
  const latest = applied.at(-1)?.migration_id ?? 0;

  for (const [key, migration] of Object.entries(migrations)) {
    const separator = key.indexOf("_");
    const id = Number(key.slice(0, separator));
    const name = key.slice(separator + 1);

    if (id > latest || previous.get(id) === name) continue;

    if (previous.has(id))
      return yield* Effect.fail(
        new Error(
          `Migration ${id} is recorded as ${previous.get(id)} instead of ${name}. Check the database journal before retrying.`,
        ),
      );
    yield* Effect.logInfo("Applying missing Postgres migration", { id, name });
    yield* migration;
    yield* sql`INSERT INTO effect_sql_migrations(migration_id,name) VALUES(${id},${name})`;
  }
});

const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(completePriorJournal);

  return yield* PgMigrator.run({ loader: PgMigrator.fromRecord(migrations) });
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
