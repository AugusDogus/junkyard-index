import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient, PgMigrator } from "@effect/sql-pg";
import { indexGuestPhraseFields } from "@junkyard-index/search/phrase-index";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createVehicleMatch } from "@junkyard-index/search/vehicle-match";
import { Config, Effect } from "effect";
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
import { createLiveModelCount } from "./migrations/live-model-count.ts";
import { verifyDefaultCountFromYardPoints } from "./migrations/default-count-yard-points.ts";
import { createFormInbox } from "./migrations/form-inbox.ts";

import { createAlertHandoff } from "./migrations/alert-handoff.ts";

import { createBillingHandoff } from "./migrations/billing-handoff.ts";
import { verifyFromYardPoints } from "./migrations/verify-from-yard-points.ts";
import { stopLiveModelCount } from "./migrations/stop-live-model-count.ts";
import { createStripeBilling } from "./migrations/stripe.ts";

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
import { createIngestionSourceDay } from "./migrations/ingestion-source-day.ts";
import { indexSearchGeoCoords } from "./migrations/search-geo-bbox.ts";
import { indexSearchGeoPoint } from "./migrations/search-geo-point.ts";
import { indexSearchLowerMake } from "./migrations/search-lower-make-index.ts";
import { indexSearchLowerMakeCover } from "./migrations/search-lower-make-cover.ts";
import { addIngestionSourceDayFailedAttempts } from "./migrations/ingestion-source-day-failed-attempts.ts";
import { seedIPullUPullCaCensusBaseline } from "./migrations/ipullupullca-census-baseline.ts";
import { seedWellerCensusBaseline } from "./migrations/weller-census-baseline.ts";
import { seedPicknpullsaCensusBaseline } from "./migrations/picknpullsa-census-baseline.ts";
import { seedRoute34CensusBaseline } from "./migrations/route34-census-baseline.ts";
import { seedCfpickandpayCensusBaseline } from "./migrations/cfpickandpay-census-baseline.ts";
import { seedJandjCensusBaseline } from "./migrations/jandj-census-baseline.ts";
import { seedEwepulletCensusBaseline } from "./migrations/ewepullet-census-baseline.ts";
import { seedLuckyselfserveCensusBaseline } from "./migrations/luckyselfserve-census-baseline.ts";
import { seedLomocaCensusBaseline } from "./migrations/lomoca-census-baseline.ts";
import { seedJacksusedCensusBaseline } from "./migrations/jacksused-census-baseline.ts";
import { seedAcepickapartCensusBaseline } from "./migrations/acepickapart-census-baseline.ts";
import { createDemandIntake } from "./migrations/demand-intake.ts";
import { addVehicleSpecFilters } from "./migrations/search-vehicle-specs.ts";
import { createBountyBoard } from "./migrations/bounty-board.ts";
import { createYardOs } from "./migrations/yard-os.ts";
import { indexFacetCountYardVehicles } from "./migrations/search-facet-count-yard-index.ts";
import { addPullerEmailAlerts } from "./migrations/puller-email-alerts.ts";
import { retireTursoRollbackJournals } from "./migrations/retire-turso-rollback-journals.ts";
import { allowSameDayOperatorRepublish } from "./migrations/same-day-operator-republish.ts";
import { createYardPathRedirect } from "./migrations/yard-path-redirect.ts";
import { addYardLastSeenAt } from "./migrations/yard-last-seen-at.ts";
import { addOfferDeliveryMethod } from "./migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "./migrations/bounty-problem.ts";
import { createPullerAlerts } from "./migrations/bounty-puller-alert.ts";
import { dropGroupCUnusedTables } from "./migrations/drop-group-c-unused-tables.ts";
import { seedGenesismetalrecyclingCensusBaseline } from "./migrations/genesismetalrecycling-census-baseline.ts";
import { seedMichigantruckCensusBaseline } from "./migrations/michigantruck-census-baseline.ts";
import { seedPaulthinCensusBaseline } from "./migrations/paulthin-census-baseline.ts";
import { seedUpickitazCensusBaseline } from "./migrations/upickitaz-census-baseline.ts";
import { seedUpullitneCensusBaseline } from "./migrations/upullitne-census-baseline.ts";
import { seedWangelinspartsCensusBaseline } from "./migrations/wangelinsparts-census-baseline.ts";
import { addSavedSearchAlertPause } from "./migrations/saved-search-alert-pause.ts";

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
    "43_packed_search_cards": addPackedSearchCards,
    "44_ingestion_source_day": createIngestionSourceDay,
    "45_search_geo_bbox": indexSearchGeoCoords,
    "46_search_lower_make_index": indexSearchLowerMake,
    "47_search_lower_make_cover": indexSearchLowerMakeCover,
    "48_stripe_billing": createStripeBilling,
    "49_ingestion_source_day_failed_attempts": addIngestionSourceDayFailedAttempts,
    "50_ipullupullca_census_baseline": seedIPullUPullCaCensusBaseline,
    "51_weller_census_baseline": seedWellerCensusBaseline,
    "52_search_geo_point": indexSearchGeoPoint,
    "53_picknpullsa_census_baseline": seedPicknpullsaCensusBaseline,
    "54_flipper_vertical_intake": createDemandIntake,
    "55_vehicle_spec_filters": addVehicleSpecFilters,
    "56_parts_puller_bounty_board": createBountyBoard,
    "57_yard_os": createYardOs,
    "58_facet_count_source_location_vehicles_index": indexFacetCountYardVehicles,
    "59_route34_census_baseline": seedRoute34CensusBaseline,
    "60_cfpickandpay_census_baseline": seedCfpickandpayCensusBaseline,
    "61_jandj_census_baseline": seedJandjCensusBaseline,
    "62_puller_email_alerts": addPullerEmailAlerts,
    "63_ewepullet_census_baseline": seedEwepulletCensusBaseline,
    "64_luckyselfserve_census_baseline": seedLuckyselfserveCensusBaseline,
    "65_lomoca_census_baseline": seedLomocaCensusBaseline,
    "66_yard_points": createYardPoints,
    "67_default_count_yard_points": verifyDefaultCountFromYardPoints,
    "68_live_model_count": createLiveModelCount,
    "69_vehicle_match": createVehicleMatch,
    "70_jacksused_census_baseline": seedJacksusedCensusBaseline,
    "71_retire_turso_rollback_journals": retireTursoRollbackJournals,
    "72_same_day_operator_republish": allowSameDayOperatorRepublish,
    "73_yard_path_redirect": createYardPathRedirect,
    "74_acepickapart_census_baseline": seedAcepickapartCensusBaseline,
    "75_yard_last_seen_at": addYardLastSeenAt,
    "76_stop_live_model_count": stopLiveModelCount,
    "77_verify_from_yard_points": verifyFromYardPoints,
    "78_drop_group_c_unused_tables": dropGroupCUnusedTables,
    "79_offer_delivery_method": addOfferDeliveryMethod,
    "80_bounty_problem": createBountyProblems,
    "81_paulthin_census_baseline": seedPaulthinCensusBaseline,
    "82_puller_alert": createPullerAlerts,
    "83_upullitne_census_baseline": seedUpullitneCensusBaseline,
    "84_saved_search_alert_pause": addSavedSearchAlertPause,
    "85_upickitaz_census_baseline": seedUpickitazCensusBaseline,
    "86_genesismetalrecycling_census_baseline": seedGenesismetalrecyclingCensusBaseline,
    "87_wangelinsparts_census_baseline": seedWangelinspartsCensusBaseline,
    "88_michigantruck_census_baseline": seedMichigantruckCensusBaseline,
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
