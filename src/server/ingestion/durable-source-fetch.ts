import type { HollanderCardObservation } from "./hollanderstores-observation";
import { crawlTraffic } from "./crawl-traffic";
import type { BristolStep } from "./bristol-delivery-receipt";
import type { Row52Run } from "./row52-capture";
import { streamAlsautoInventoryFromProvider } from "./alsauto-connector";
import { streamHarrysInventory } from "./harrys-connector";
import { streamBudgetInventory } from "./budget-connector";
import { streamIPullUPullCaInventory } from "./ipullupullca-connector";
import { streamStandardupicInventory } from "./standardupic-connector";
import { streamWellerInventory } from "./weller-connector";
import { streamPicknpullsaInventory } from "./picknpullsa-connector";
import { streamRoute34Inventory } from "./route34-connector";
import { streamCfpickandpayInventory } from "./cfpickandpay-connector";
import { streamJandjInventory } from "./jandj-connector";
import { streamEwepulletInventory } from "./ewepullet-connector";
import { streamLuckyselfserveInventory } from "./luckyselfserve-connector";
import { streamLomocaInventory } from "./lomoca-connector";
import { streamJacksusedInventory } from "./jacksused-connector";
import { streamAcepickapartInventory } from "./acepickapart-connector";
import { streamHeavytruckpartsInventory } from "./heavytruckparts-connector";
import { streamVinplusInventory } from "./vinplus-connector";
import type { UrgiisRun } from "./urgiis-ordinary";
import { streamCstruckInventory } from "./cstruck-connector";
import { streamByotInventoryFromProvider } from "./byot-connector";
import { ByotCursor } from "./byot-cursor";
import {
  loadByotFailedAttemptCursor,
  loadByotPublishedCursor,
} from "./byot-history";
import { loadPublishedSourceCursor } from "./published-source-cursor";
import type { Yard } from "~/lib/yard";
import type { OnYards } from "./yard-metadata";
import { Effect } from "effect";
import { PausedChunkWait } from "./paused-chunk-wait";
import { streamWrenchApartInventory } from "./wrenchapart-connector";
import { streamIPullUPullInventory } from "./ipullupull-connector";
import { streamUpullitwaInventory } from "./upullitwa-connector";
import { streamPartsGaloreInventory } from "./partsgalore-connector";
import { streamRtpInventory } from "./rtp-connector";
import { streamNvpapInventory } from "./nvpap-connector";
import { streamPontiacInventory } from "./pontiac-connector";
import { streamAeroInventory } from "./aero-connector";
import { streamChesterfieldInventory } from "./chesterfield-connector";
import { streamUtpapInventory } from "./utpap-connector";
import { streamTritownInventory } from "./tritown-connector";
import { streamWhitebradstreetInventory } from "./whitebradstreet-connector";
import { streamMidwayInventory } from "./midway-connector";
import { streamRightwayInventory } from "./rightway-connector";
import { streamDdautoInventory } from "./ddauto-connector";
import { streamRivervalleyInventory } from "./rivervalley-connector";
import { streamFenixInventory } from "./fenix-connector";
import { streamImportapartInventory } from "./importapart-connector";
import { streamBigtruckpageInventory } from "./bigtruckpage-connector";
import { streamSpeedysInventory } from "./speedys-connector";
import { streamArmyInventory } from "./army-connector";
import { streamIdipullInventory } from "./idipull-connector";
import { streamPullsavewaInventory } from "./pullsavewa-connector";
import { streamLittletonInventory } from "./littleton-connector";
import { streamJolietInventory } from "./joliet-connector";
import {
  streamAlln1Inventory,
  streamGrandpajohnsInventory,
} from "./alln1-connector";
import { streamPickersCoverage } from "./pickers-coverage-connector";
import { streamPipesInventory } from "./pipes-connector";
import { streamUwrenchInventory } from "./uwrench-connector";
import { streamMillerstownInventory } from "./millerstown-connector";
import { configuredPickapartvaCapture } from "./pickapartva-observation";
import { streamPickapartvaInventory } from "./pickapartva-connector";
import { streamMccauleyInventory } from "./mccauley-connector";
import { streamRustyhookInventory } from "./rustyhook-connector";
import { streamAviationInventory } from "./aviation-connector";
import { streamChazInventory } from "./chaz-connector";
import { streamAwapInventory } from "./awap-connector";
import { streamClearsalvageInventory } from "./clearsalvage-connector";
import { streamAplusInventory } from "./aplus-connector";
import { streamCentralInventory } from "./central-connector";
import { streamCoutuInventory } from "./coutu-connector";
import { streamKodakInventory } from "./kodak-connector";
import { streamRohnerInventory } from "./rohner-connector";
import { streamPrattInventoryFromProvider } from "./pratt-connector";
import { PRATT_CONTRACT } from "./pratt-configuration";
import { streamCars4PartsInventoryFromProvider } from "./cars4parts-connector";
import { CARS4PARTS_CONTRACT } from "./cars4parts-configuration";
import { streamMeeksInventory } from "./meeks-connector";
import { streamBrandywineInventory } from "./brandywine-connector";
import { streamRmmdtpInventoryFromProvider } from "./rmmdtp-connector";
import { RMMDTP_CONTRACT } from "./rmmdtp-configuration";
import { streamCaltonInventoryFromProvider } from "./calton-connector";
import {
  caltonRetentionRun,
  retainCaltonBodies,
  type CaltonOrdinaryBody,
} from "./calton-ordinary-retention";
import { streamSandwInventoryFromProvider } from "./sandw-connector";
import { streamBeaversInventory } from "./beavers-connector";
import { streamIndianriverInventoryFromProvider } from "./indianriver-connector";
import { streamDentonInventoryFromProvider } from "./denton-connector";
import { streamScottsInventory } from "./scotts-connector";
import { streamDutchersInventory } from "./dutchers-connector";
import { streamChasencarsInventoryFromProvider } from "./chasencars-connector";
import { streamWeberbrothersInventoryFromProvider } from "./weberbrothers-provider";
import { streamHawaiipartsInventory } from "./hawaiiparts-connector";
import { streamModernmuscleInventory } from "./modernmuscle-connector";
import { streamCarsandpartsInventory } from "./carsandparts-connector";
import { streamSpartanInventory } from "./spartan-connector";
import { streamOemgarageInventoryFromProvider } from "./oemgarage-connector";
import { streamHagermanInventory } from "./hagerman-connector";
import { streamKandrInventoryFromProvider } from "./kandr-connector";
import { KANDR_CONTRACT } from "./kandr-configuration";
import { KANDR_YARD } from "./kandr-snapshot";
import { streamJimsimportInventoryFromProvider } from "./jimsimport-connector";
import { streamLonestarimportsInventoryFromProvider } from "./lonestarimports-connector";
import { streamAlshnedInventory } from "./alshned-connector";
import { streamOemInventoryFromProvider } from "./oem-connector";
import { OEM_LOCATION, OEM_YARD } from "./oem-yard-metadata";
import { SourceValidationPolicy } from "./source-validation";
import { CALTON_CONTRACT, CALTON_YARD } from "./calton-configuration";
import { DonorPhotoStore } from "./donor-photo-store";
import { env } from "~/env";
import {
  connectorChunkMetrics,
  type ConnectorChunkResult,
} from "./connector-chunk";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import {
  getDurableSourceDefinition,
  type DurableCursorFor,
  type DurableIngestionSource,
} from "./durable-source";
import { Config, Database } from "./context";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import {
  AutorecyclerOrgGeoStoreContext,
  type AutorecyclerOrgGeoStore,
} from "./autorecycler-geo";
import {
  KernelUsageStoreContext,
  type KernelUsageStore,
} from "./kernel-usage-store";
import { PersistenceError } from "./errors";
import { loadOptionalLegacyDb, runIngestionEffect } from "./runtime";
import { type DurableSourceCrawlContext } from "./source-crawl-context";
import { URGIIS_CENSUS_SEED_PREFIX } from "./urgiis-census-seeds";
import type { WeberbrothersDetailCache } from "./weberbrothers-detail-cache";
import { TEARAPART_SITE_CONFIG } from "./tap-sites";
import {
  streamTapInventory,
  streamTapSiteInventory,
} from "./tap-inventory-connector";
import type { CanonicalVehicle } from "./types";
import { YardCheckPolicy } from "./yard-check-policy";

type OnVehicleBatch = (
  vehicles: CanonicalVehicle[],
) => Effect.Effect<void, never, never>;

export interface DurableSourceFetchRuntimeOptions {
  /** Loads checkpoint state (URG census, Hollander cursor, U Pull R Parts
   * directory, AutoRecycler Ario state) from R2 handoff or fallback store. */
  readonly loadCheckpointState?: (path: string) => Promise<unknown>;
  /** Loads an R2-backed URG IIS census seed (under `urgiis-census-seeds/v1/`). */
  readonly loadUrgiisCensusSeed?: (path: string) => Promise<unknown>;
  /** Live per-source crawl context hydrated from Postgres / R2 by the Worker. */
  readonly sourceContext?: DurableSourceCrawlContext;
  /** Kernel spend store for metered browser sources (R2-backed on Cloudflare). */
  readonly kernelUsageStore?: KernelUsageStore;
  /** AutoRecycler org geo cache store (R2-backed on Cloudflare). */
  readonly autorecyclerOrgGeoStore?: AutorecyclerOrgGeoStore;
  /** Weber Brothers detail cache store (R2-backed on Cloudflare). */
  readonly weberbrothersDetailCache?: WeberbrothersDetailCache;
  /** Optional single-tenant filter for autonomous per-tenant `urgiis:<tenant>` runs. */
  readonly urgiisTenantCode?: string;
}

interface FetchContext {
  deliveryStep?: BristolStep;
  row52Run?: Row52Run;
  urgiisRun?: UrgiisRun;
  urgiisTenantCode?: string;
  previousCursor?: unknown;
  requestedAt?: number;
  loadCheckpointState?: (path: string) => Promise<unknown>;
  loadUrgiisCensusSeed?: (path: string) => Promise<unknown>;
  sourceContext?: DurableSourceCrawlContext;
  weberbrothersDetailCache?: WeberbrothersDetailCache;
  maxPages: number;
  onBatch: OnVehicleBatch;
  onYards: OnYards;
  yardsByCode: Map<string, Yard>;
  vehiclesByVin: Map<string, CanonicalVehicle>;
}

function resolveCheckpointStateLoader(
  context: FetchContext,
): (path: string) => Promise<unknown> {
  if (context.loadCheckpointState) return context.loadCheckpointState;
  return async (path) => {
    throw new Error(
      `Checkpoint state ${path} cannot be loaded because this run has no R2 checkpoint loader. Prior published inventory is preserved; restart the run.`,
    );
  };
}

function resolveDonorPhotoStore(): DonorPhotoStore {
  const mirrorUrl = process.env.DONOR_PHOTO_MIRROR_URL?.trim();
  const mirrorToken = process.env.DONOR_PHOTO_MIRROR_TOKEN?.trim();
  if (mirrorUrl && mirrorToken) {
    return DonorPhotoStore.remoteR2({
      url: mirrorUrl,
      token: mirrorToken,
    });
  }
  throw new Error(
    "Donor photo storage is not configured: set DONOR_PHOTO_MIRROR_URL and DONOR_PHOTO_MIRROR_TOKEN for R2 storage. Prior published inventory is preserved.",
  );
}

async function resolvePreviousCursor(
  source: DurableIngestionSource,
  context: FetchContext,
): Promise<unknown> {
  if (context.previousCursor !== undefined) return context.previousCursor;
  const legacyDb = await loadOptionalLegacyDb();
  if (legacyDb === null) return null;
  return await loadPublishedSourceCursor(legacyDb, source);
}

type DurableSourceFetcher<Source extends DurableIngestionSource> = (
  cursor: DurableCursorFor<Source>,
  context: FetchContext,
) => Promise<FetchedDurableSourceChunk<Source>>;

type DurableSourceFetcherRegistry = {
  [Source in DurableIngestionSource]: DurableSourceFetcher<Source>;
};

function toFetchedChunk<Source extends DurableIngestionSource, Cursor>(
  result: Omit<ConnectorChunkResult<Source, Cursor>, "source">,
  toCursor: (cursor: Cursor) => DurableCursorFor<Source>,
  vehiclesByVin: Map<string, CanonicalVehicle>,
  yardsByCode: Map<string, Yard>,
): FetchedDurableSourceChunk<Source> {
  return {
    cursor: toCursor(result.cursor),
    status: result.status,
    pagesProcessed: result.pagesProcessed,
    ...connectorChunkMetrics(result, vehiclesByVin.size),
    errors: result.errors,
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    vehicles: [...vehiclesByVin.values()],
    yards: [...yardsByCode.values()],
    observedVins: result.observedVins ?? [],
    yardChecks: result.yardChecks,
    checkpointState: result.checkpointState,
    restart: result.restart,
    failureKind: result.failureKind,
  };
}

const DURABLE_SOURCE_FETCHERS: DurableSourceFetcherRegistry = {
  hollanderstores: async (cursor, context) => {
    const [
      { hollanderstoresChunkPages, streamHollanderstoresDurableInventory },
      { streamHollanderstoresInventoryFromProvider },
      { HOLLANDERSTORES_YARDS },
      { observeHollanderCard },
      { fetchHollanderstoresPage },
      { retainHollanderCheckpoint },
    ] = await Promise.all([
      import("./hollanderstores-durable"),
      import("./hollanderstores-provider"),
      import("./hollanderstores-yard-metadata"),
      import("./hollanderstores-observation"),
      import("./hollanderstores-client"),
      import("./hollanderstores-native-checkpoint"),
    ]);
    const chunkPages = hollanderstoresChunkPages(cursor, context.maxPages);
    const selected = new Set(
      process.env.HOLLANDER_NATIVE_YARDS?.split(",").map((code) => code.trim()),
    );
    const configured =
      selected.size > 0 &&
      [...selected].every((code) =>
        HOLLANDERSTORES_YARDS.some((y) => y.code === code),
      );
    const step =
      configured && chunkPages === 1 ? context.deliveryStep : undefined;
    let knownMakes: Readonly<Record<string, string>> | undefined;
    let observation: HollanderCardObservation | undefined;
    const cachedMakes =
      context.sourceContext?.kind === "hollanderstores"
        ? context.sourceContext.vinMakes
        : undefined;
    const next = toFetchedChunk<"hollanderstores", typeof cursor>(
      await runIngestionEffect(
        streamHollanderstoresDurableInventory(
          {
            ...(step && {
              onKnownMakes: (makes) => {
                knownMakes = makes;
              },
              readPage: (yard, page, phase) => {
                observation =
                  selected.has(yard.code) && page === 1
                    ? observeHollanderCard(yard, phase)
                    : undefined;
                return fetchHollanderstoresPage(
                  yard,
                  undefined,
                  page,
                  observation,
                );
              },
            }),
            loadState: resolveCheckpointStateLoader(context),
            startCursor: cursor,
            maxPages: chunkPages,
            previousAcceptedCount: null,
            onBatch: context.onBatch,
            onYards: context.onYards,
          },
          (providerOptions) =>
            streamHollanderstoresInventoryFromProvider({
              ...providerOptions,
              cachedMakes,
            }),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
    return step
      ? crawlTraffic.exit(() =>
          retainHollanderCheckpoint(
            step,
            cursor,
            next,
            observation,
            knownMakes,
            env.BLOB_READ_WRITE_TOKEN,
          ),
        )
      : next;
  },
  lonestarimports: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamLonestarimportsInventoryFromProvider({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousAcceptedCount: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  heavytruckparts: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamHeavytruckpartsInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousAcceptedCount: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  cstruck: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCstruckInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousAcceptedCount: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  alshned: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAlshnedInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousAcceptedCount: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  jimsimport: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamJimsimportInventoryFromProvider({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("jimsimport", context)
              : null,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  kandr: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamKandrInventoryFromProvider({
          contract: KANDR_CONTRACT,
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousUniqueInventory: null,
          onBatch: context.onBatch,
        }).pipe(
          Effect.tap((result) =>
            result.status === "complete" && result.count > 0
              ? context.onYards([KANDR_YARD])
              : Effect.void,
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  hagerman: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamHagermanInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Shared validation compares the prior published complete count.
          previousAcceptedCount: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  hawaiiparts: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamHawaiipartsInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  modernmuscle: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamModernmuscleInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  carsandparts: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCarsandpartsInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  spartan: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamSpartanInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  oemgarage: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamOemgarageInventoryFromProvider({
          startCursor: cursor,
          maxPages: context.maxPages,
          // Durable validation compares the prior published complete count.
          previousUniqueInventory: null,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  weberbrothers: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamWeberbrothersInventoryFromProvider({
          startCursor: cursor,
          maxPages: context.maxPages,
          minimumUniqueInventory:
            SourceValidationPolicy.minimumUniqueInventory.weberbrothers,
          // Durable validation compares the prior published complete count.
          previousUniqueInventory: null,
          detailCache: context.weberbrothersDetailCache,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  alsauto: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAlsautoInventoryFromProvider({
          // Durable validation checks the prior published count before reconciliation.
          previousAcceptedCount: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  chasencars: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamChasencarsInventoryFromProvider({
          // Durable validation checks the prior published count before reconciliation.
          previousAcceptedCount: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  dutchers: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamDutchersInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  oem: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamOemInventoryFromProvider({
          location: OEM_LOCATION,
          minimumUniqueInventory:
            SourceValidationPolicy.minimumUniqueInventory.oem,
          // Durable validation checks previous published inventory before reconciliation.
          previousUniqueInventory: null,
          startCursor: cursor,
          previousCursor:
            cursor.state.phase === "arrivals" && cursor.state.day === null
              ? await resolvePreviousCursor("oem", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
          Effect.tap((result) =>
            result.status === "complete" && result.count > 0
              ? context.onYards([OEM_YARD])
              : Effect.void,
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  scotts: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamScottsInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("scotts", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  harrys: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamHarrysInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  budget: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamBudgetInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  standardupic: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamStandardupicInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  weller: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamWellerInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  picknpullsa: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPicknpullsaInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  route34: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRoute34Inventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  cfpickandpay: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCfpickandpayInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  jandj: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamJandjInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  ewepullet: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamEwepulletInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  luckyselfserve: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamLuckyselfserveInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  lomoca: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamLomocaInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  jacksused: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamJacksusedInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  acepickapart: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAcepickapartInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  indianriver: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamIndianriverInventoryFromProvider({
          // Durable validation checks the previous published count before reconciliation.
          previousUniqueInventory: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  denton: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamDentonInventoryFromProvider({
          // Durable validation checks the previous published count before reconciliation.
          previousAcceptedCount: null,
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("denton", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  beavers: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamBeaversInventory({
          // Durable validation checks the previous published count before reconciliation.
          previousAcceptedCount: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  sandw: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamSandwInventoryFromProvider({
          // Durable validation checks the previous published count before reconciliation.
          previousUniqueInventory: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  calton: async (cursor, context) => {
    const archiveRun = caltonRetentionRun(context.deliveryStep);
    const bodies: CaltonOrdinaryBody[] = [];
    const result = await runIngestionEffect(
      streamCaltonInventoryFromProvider({
        contract: CALTON_CONTRACT,
        // Durable validation checks the previous published count before reconciliation.
        previousUniqueInventory: null,
        startCursor: cursor,
        previousCursor:
          cursor.phase !== "complete" && cursor.day === null
            ? await resolvePreviousCursor("calton", context)
            : null,
        maxPages: context.maxPages,
        onBatch: context.onBatch,
        ...(archiveRun
          ? {
              onDocument: (url: string, document: string) =>
                bodies.push({ url, document }),
            }
          : {}),
      }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            for (const warning of result.warnings) console.warn(warning);
          }),
        ),
        Effect.tap((result) =>
          result.status === "complete"
            ? context.onYards([CALTON_YARD])
            : Effect.void,
        ),
      ),
    );
    if (archiveRun)
      await retainCaltonBodies(archiveRun, bodies, env.BLOB_READ_WRITE_TOKEN);
    return toFetchedChunk(
      result,
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  rmmdtp: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRmmdtpInventoryFromProvider({
          contract: RMMDTP_CONTRACT,
          // Durable validation checks the previous published count before reconciliation.
          previousUniqueInventory: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  brandywine: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamBrandywineInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  cars4parts: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCars4PartsInventoryFromProvider({
          contract: CARS4PARTS_CONTRACT,
          // Durable validation checks source history and persisted per-yard drift
          // before allowing reconciliation. Standalone callers supply counts.
          previousUniqueInventory: { heyworth: null, armington: null },
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  meeks: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamMeeksInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  byot: async (cursor, context) => {
    let previousCursor: ByotCursor | null = null;
    let failedAttemptCursor: string | null = null;
    if (cursor.phase === "initial") {
      if (context.previousCursor !== undefined) {
        const parsed = ByotCursor.parse(context.previousCursor);
        previousCursor =
          parsed.ok && parsed.value.phase === "complete" ? parsed.value : null;
      } else {
        const legacyDb = await loadOptionalLegacyDb();
        if (legacyDb !== null) {
          previousCursor = await loadByotPublishedCursor(legacyDb);
          failedAttemptCursor = await loadByotFailedAttemptCursor(
            legacyDb,
            Date.now(),
          );
        }
      }
    }
    return toFetchedChunk(
      await runIngestionEffect(
        streamByotInventoryFromProvider({
          startCursor: cursor,
          previousCursor,
          failedAttemptCursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  vinplus: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamVinplusInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings ?? [])
                console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  urgiis: async (cursor, context) => {
    const [
      { captureUrgiisChunk },
      { urgiisChallengeReader, urgiisPageReader, urgiisSessions },
      { streamUrgiisRun },
      { loadUrgiisPublishedCursor },
      { URGIIS_TENANTS },
    ] = await Promise.all([
      import("./urgiis-ordinary"),
      import("./urgiis-client"),
      import("./urgiis-run"),
      import("./urgiis-history"),
      import("./urgiis-configuration"),
    ]);
    const filteredTenants =
      context.urgiisTenantCode !== undefined
        ? URGIIS_TENANTS.filter((t) => t.code === context.urgiisTenantCode)
        : undefined;
    if (filteredTenants !== undefined && filteredTenants.length === 0) {
      throw new Error(
        `Unknown URG IIS tenant code: "${context.urgiisTenantCode}". Refusing to fall back to all ${URGIIS_TENANTS.length} URG tenants.`,
      );
    }
    const run = context.urgiisRun;
    const capture = run ? captureUrgiisChunk(run, cursor.checksum) : undefined;
    const previousCursor =
      cursor.startedAt === null
        ? context.previousCursor !== undefined
          ? context.previousCursor
          : await (async () => {
              const legacyDb = await loadOptionalLegacyDb();
              return legacyDb !== null
                ? loadUrgiisPublishedCursor(legacyDb)
                : null;
            })()
        : null;
    // Tenants whose `transport` is "proxy" route through the opt-in
    // residential proxy (zero browser sessions); "browser" tenants share one
    // metered browser session; "boat" tenants use the challenge reader; every
    // other tenant is read directly.
    const result = await runIngestionEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* Config;
          const challengeReader = yield* urgiisChallengeReader();
          const readPage = yield* urgiisPageReader(
            yield* urgiisSessions,
            capture?.document,
            IngestionProxy.withStickySession(
              config.ingestionProxyUrl,
              BrowserProfiles.currentSessionId(),
            ),
            challengeReader,
          );
          const chunkTenants = filteredTenants?.length
            ? filteredTenants
            : URGIIS_TENANTS;
          const chunkResult = yield* streamUrgiisRun({
            requestedAt: context.requestedAt,
            readPage,
            ...(filteredTenants?.length ? { tenants: filteredTenants } : {}),
            startCursor: cursor,
            previousCursor,
            loadCensus: async (path) => {
              if (
                path.startsWith(URGIIS_CENSUS_SEED_PREFIX) &&
                context.loadUrgiisCensusSeed
              ) {
                return await context.loadUrgiisCensusSeed(path);
              }
              return await resolveCheckpointStateLoader(context)(path);
            },
            maxPages: context.maxPages,
            onBatch: context.onBatch,
            onYards: context.onYards,
          }).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                for (const warning of result.warnings) console.warn(warning);
              }),
            ),
          );
          const completedCodes = new Set(
            chunkResult.cursor.completed.map((c) => c.code),
          );
          const boatRemaining = chunkTenants.some(
            (tenant) =>
              tenant.transport === "boat" && !completedCodes.has(tenant.code),
          );
          const release = challengeReader?.release;
          if (!boatRemaining && release) {
            yield* Effect.promise(() => release().catch(() => undefined));
          }
          return chunkResult;
        }),
      ),
    );
    const fetched = toFetchedChunk<"urgiis", typeof cursor>(
      result,
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
    if (!run || !capture) return fetched;
    return {
      ...fetched,
      urgiisChunk: {
        version: 1,
        runId: run.runId,
        schedule: run.schedule,
        senders: run.senders,
        ...(result.seed !== undefined && { seed: result.seed }),
        before: cursor.checksum,
        after: fetched.cursor.checksum,
        beforeState: cursor.stateHash,
        afterState: fetched.cursor.stateHash,
        runKind: fetched.cursor.runKind ?? "incremental",
        // The receipt has no name for several tenants under way at once.
        phase: fetched.cursor.phase === "complete" ? "complete" : "opening",
        completed: fetched.cursor.completed,
        attempts: capture.attempts,
      },
    };
  },
  allied: async (cursor, context) => {
    const [{ streamAlliedInventoryFromProvider }, { ALLIED_CONTRACT }] =
      await Promise.all([
        import("./allied-connector"),
        import("./allied-configuration"),
      ]);
    return toFetchedChunk(
      await runIngestionEffect(
        streamAlliedInventoryFromProvider({
          contract: ALLIED_CONTRACT,
          // Durable source validation checks the previous published count.
          previousUniqueInventory: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  pratt: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPrattInventoryFromProvider({
          contract: PRATT_CONTRACT,
          // Durable source validation checks the previous published count.
          previousUniqueInventory: null,
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  rohner: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRohnerInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  kodak: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamKodakInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  six03: async (cursor, context) => {
    const { streamSix03Inventory } = await import("./six03-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamSix03Inventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("six03", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  central: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCentralInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("central", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  northwest: async (cursor, context) => {
    const { streamNorthwestInventory } = await import("./northwest-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamNorthwestInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("northwest", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  coutu: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamCoutuInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  aplus: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAplusInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("aplus", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  clearsalvage: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamClearsalvageInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  awap: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAwapInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  citymotors: async (cursor, context) => {
    const { streamCitymotorsInventory } =
      await import("./citymotors-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamCitymotorsInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("citymotors", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  chaz: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamChazInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("chaz", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  aviation: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAviationInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase !== "complete" && cursor.day === null
              ? await resolvePreviousCursor("aviation", context)
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  rustyhook: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRustyhookInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  mccauley: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamMccauleyInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  pickapartva: async (cursor, context) => {
    const capture = configuredPickapartvaCapture(
      context.deliveryStep?.runId,
      cursor,
    );
    const result = await runIngestionEffect(
      streamPickapartvaInventory({
        startCursor: cursor,
        maxPages: context.maxPages,
        onBatch: context.onBatch,
        onYards: context.onYards,
        capture,
      }),
    );
    const next = capture ? await capture.close(result.cursor) : result.cursor;

    return toFetchedChunk(
      result,
      () => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  millerstown: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamMillerstownInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  uwrench: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamUwrenchInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  pickers: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPickersCoverage({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  pipes: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPipesInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings ?? [])
                console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  alln1: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAlln1Inventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  grandpajohns: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamGrandpajohnsInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  joliet: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamJolietInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  michigantruck: async (cursor, context) => {
    const { streamMichigantruckInventory } =
      await import("./michigantruck-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamMichigantruckInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  littleton: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamLittletonInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  idipull: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamIdipullInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  bigd: async (cursor, context) => {
    const { streamBigdInventory } = await import("./bigd-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamBigdInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  pullsavewa: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPullsavewaInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  fenix: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamFenixInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  bigtruckpage: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamBigtruckpageInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  speedys: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamSpeedysInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  importapart: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamImportapartInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  army: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamArmyInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  tritown: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamTritownInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  whitebradstreet: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamWhitebradstreetInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  midway: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamMidwayInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  rightway: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRightwayInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  ddauto: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamDdautoInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  rivervalley: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRivervalleyInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  utpap: async (cursor, context) => {
    const photoStore = resolveDonorPhotoStore();
    return toFetchedChunk(
      await runIngestionEffect(
        streamUtpapInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
          photoStore,
          appOrigin: env.NEXT_PUBLIC_APP_URL,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  chesterfield: async (cursor, context) => {
    const photoStore = resolveDonorPhotoStore();
    return toFetchedChunk(
      await runIngestionEffect(
        streamChesterfieldInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
          photoStore,
          appUrl: env.NEXT_PUBLIC_APP_URL,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  vanderhaags: async (cursor, context) => {
    const [{ streamVanderHaagsInventory }, { loadVanderHaagsPublishedCursor }] =
      await Promise.all([
        import("./vanderhaags-connector"),
        import("./vanderhaags-history"),
      ]);
    return toFetchedChunk(
      await runIngestionEffect(
        streamVanderHaagsInventory({
          startCursor: cursor,
          previousCursor:
            cursor.phase === "start"
              ? context.previousCursor !== undefined
                ? context.previousCursor
                : await (async () => {
                    const legacyDb = await loadOptionalLegacyDb();
                    return legacyDb !== null
                      ? loadVanderHaagsPublishedCursor(legacyDb)
                      : null;
                  })()
              : null,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  aero: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamAeroInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  pontiac: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPontiacInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  nvpap: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamNvpapInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              // Names each withheld contradictory row.
              for (const warning of result.warnings) console.warn(warning);
            }),
          ),
        ),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  rtp: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamRtpInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  ipullupull: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamIPullUPullInventory({
          startCursor: cursor.catalog,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (catalog) => ({ source: "ipullupull", catalog }),
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  ipullupullca: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamIPullUPullCaInventory({
          startCursor: cursor.catalog,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (catalog) => ({ source: "ipullupullca", catalog }),
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  upullitwa: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamUpullitwaInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  partsgalore: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamPartsGaloreInventory({
          startCursor: cursor.catalog,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (catalog) => ({ source: "partsgalore", catalog }),
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  wrenchapart: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamWrenchApartInventory({
          startCursor: cursor,
          maxPages: context.maxPages,
          onBatch: context.onBatch,
          onYards: context.onYards,
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  upullrparts: async (cursor, context) => {
    const [{ streamUpullRPartsInventory }, { UpullRPartsHistory }] =
      await Promise.all([
        import("./upullrparts-connector"),
        import("./upullrparts-history"),
      ]);
    const historyContext =
      context.sourceContext?.kind === "upullrparts"
        ? context.sourceContext
        : undefined;
    const loadHistory = historyContext
      ? async () =>
          UpullRPartsHistory.fromRows(
            historyContext.rows.map(
              ([
                vin,
                make,
                stockNumber,
                imageUrl,
                locationCode,
                availableDate,
                missingSinceAt,
              ]) => ({
                vin,
                make,
                stockNumber,
                imageUrl,
                locationCode,
                availableDate,
                missingSinceAt,
              }),
            ),
            historyContext.publishedDay,
          )
      : undefined;
    return toFetchedChunk(
      await runIngestionEffect(
        streamUpullRPartsInventory({
          startCursor: cursor,
          onBatch: context.onBatch,
          onYards: context.onYards,
          loadState: resolveCheckpointStateLoader(context),
          ...(loadHistory ? { loadHistory } : {}),
        }),
      ),
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  pyp: async (cursor, context) => {
    const { streamPypInventory } = await import("./pyp-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamPypInventory({
          onBatch: context.onBatch,
          onYards: context.onYards,
          cursor,
          maxPages: context.maxPages,
        }).pipe(Effect.scoped),
      ),
      (nextCursor) => nextCursor,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  row52: async (cursor, context) => {
    const [
      { row52Capture, row52CaptureConfig },
      { loadConfiguredRow52YardExclusionIds },
      { streamRow52Inventory },
      { retainRow52Checkpoint },
    ] = await Promise.all([
      import("./row52-capture"),
      import("./row52-yard-exclusion"),
      import("./row52-connector"),
      import("./row52-checkpoint"),
    ]);
    const run = context.row52Run;
    const config = run && row52CaptureConfig();
    const capture =
      run && config ? row52Capture(config, run, cursor) : undefined;
    const excludedLocationIds = await runIngestionEffect(
      loadConfiguredRow52YardExclusionIds(),
    );
    const result = await runIngestionEffect(
      streamRow52Inventory({
        onBatch: context.onBatch,
        onYards: context.onYards,
        cursor,
        excludedLocationIds,
        maxPages: context.maxPages,
        capture,
      }).pipe(Effect.scoped),
    );
    const fetched = toFetchedChunk<"row52", typeof result.cursor>(
      result,
      (next) => next,
      context.vehiclesByVin,
      context.yardsByCode,
    );
    return run && capture
      ? retainRow52Checkpoint(
          run,
          cursor,
          fetched,
          excludedLocationIds,
          capture,
          env.BLOB_READ_WRITE_TOKEN,
        )
      : fetched;
  },
  autorecycler: async (cursor, context) => {
    const { streamAutorecyclerInventory } =
      await import("./autorecycler-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamAutorecyclerInventory({
          loadArioState: resolveCheckpointStateLoader(context),
          onBatch: context.onBatch,
          onYards: context.onYards,
          startCursor: cursor,
          maxPages: context.maxPages,
        }).pipe(Effect.scoped),
      ),
      (nextCursor) => nextCursor,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  pullapart: async (cursor, context) => {
    const [
      { streamPullapartInventory },
      { loadPullapartCachedEnrichments, resolvePullapartCachedEnrichments },
    ] = await Promise.all([
      import("./pullapart-connector"),
      import("./pullapart-enrichment-cache"),
    ]);
    const pullapartContext =
      context.sourceContext?.kind === "pullapart"
        ? context.sourceContext
        : undefined;
    const storedRows = pullapartContext
      ? pullapartContext.rows.map(
          ([
            vin,
            stockNumber,
            locationCode,
            color,
            imageUrl,
            engine,
            trim,
            transmission,
          ]) => ({
            vin,
            stockNumber,
            locationCode,
            color,
            imageUrl,
            engine,
            trim,
            transmission,
          }),
        )
      : undefined;
    return toFetchedChunk(
      await runIngestionEffect(
        streamPullapartInventory({
          onBatch: context.onBatch,
          onYards: context.onYards,
          loadCachedEnrichments: storedRows
            ? (rows) =>
                Effect.succeed(
                  resolvePullapartCachedEnrichments(storedRows, rows),
                )
            : loadPullapartCachedEnrichments,
          startAfter: cursor,
          maxPages: context.maxPages,
        }).pipe(Effect.scoped),
      ),
      (nextCursor) => nextCursor,
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  upullitne: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamTapInventory({
          onBatch: context.onBatch,
          onYards: context.onYards,
          startStoreIndex: cursor.storeIndex,
          maxPages: context.maxPages,
        }).pipe(Effect.scoped),
      ),
      (storeIndex) => ({ source: "upullitne", storeIndex }),
      context.vehiclesByVin,
      context.yardsByCode,
    ),
  upullitdavie: async (cursor, context) => {
    const { streamUpullitDavieInventory } =
      await import("./upullit-davie-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamUpullitDavieInventory({
          onBatch: context.onBatch,
          onYards: context.onYards,
          startCursor: cursor,
          maxPages: context.maxPages,
        }),
      ),
      (nextCursor) => ({ source: "upullitdavie", ...nextCursor }),
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  gopullit: async (cursor, context) => {
    const { streamGopullitInventory } = await import("./gopullit-connector");
    return toFetchedChunk(
      await runIngestionEffect(
        streamGopullitInventory({
          onBatch: context.onBatch,
          onYards: context.onYards,
          startCursor: cursor,
          maxPages: context.maxPages,
        }),
      ),
      (nextCursor) => ({ source: "gopullit", ...nextCursor }),
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  pullnsave: async (cursor, context) => {
    const [{ streamPullNSaveInventory }, { loadCachedPullNSaveYards }] =
      await Promise.all([
        import("./pullnsave-connector"),
        import("./pullnsave-yard-directory"),
      ]);
    const preloadedYards =
      context.sourceContext?.kind === "pullnsave"
        ? context.sourceContext.yards
        : undefined;
    return toFetchedChunk(
      await runIngestionEffect(
        Effect.gen(function* () {
          let cachedYards: readonly Yard[];
          if (preloadedYards !== undefined) {
            cachedYards = preloadedYards;
          } else {
            const database = yield* Database;
            cachedYards =
              database !== null
                ? yield* Effect.tryPromise({
                    try: () => loadCachedPullNSaveYards(database),
                    catch: (cause) =>
                      new PersistenceError({
                        operation: "pullnsave.yards.load",
                        cause,
                      }),
                  })
                : [];
          }
          return yield* streamPullNSaveInventory({
            cachedYards,
            onBatch: context.onBatch,
            onYards: context.onYards,
            startCursor: cursor.page,
            maxPages: context.maxPages,
          });
        }),
      ),
      (page) => ({ source: "pullnsave", page }),
      context.vehiclesByVin,
      context.yardsByCode,
    );
  },
  tearapart: async (cursor, context) =>
    toFetchedChunk(
      await runIngestionEffect(
        streamTapSiteInventory({
          config: TEARAPART_SITE_CONFIG,
          onBatch: context.onBatch,
          onYards: context.onYards,
          startStoreIndex: cursor.storeIndex,
          maxPages: context.maxPages,
        }).pipe(Effect.scoped),
      ),
      (storeIndex) => ({ source: "tearapart", storeIndex }),
      context.vehiclesByVin,
      context.yardsByCode,
    ),
};

function getDurableSourceFetcher<Source extends DurableIngestionSource>(
  source: Source,
): DurableSourceFetcher<Source> {
  return DURABLE_SOURCE_FETCHERS[source];
}

export async function fetchDurableSourceChunk<
  Source extends DurableIngestionSource,
>(
  cursor: DurableCursorFor<Source>,
  row52Run?: Row52Run,
  deliveryStep?: BristolStep,
  urgiisRun?: UrgiisRun,
  previousCursor?: unknown,
  /** When the chunk's request arrived, for a caller that times it out. */
  requestedAt?: number,
  runtimeOptions?: DurableSourceFetchRuntimeOptions,
): Promise<FetchedDurableSourceChunk<Source>> {
  const vehiclesByVin = new Map<string, CanonicalVehicle>();
  const yardsByCode = new Map<string, Yard>();
  const onYards: OnYards = (yards) =>
    Effect.sync(() => {
      for (const yard of yards) yardsByCode.set(yard.code, yard);
    });
  const onBatch = (vehicles: CanonicalVehicle[]) =>
    Effect.sync(() => {
      for (const vehicle of vehicles) {
        if (!vehiclesByVin.has(vehicle.vin))
          vehiclesByVin.set(vehicle.vin, vehicle);
      }
    });
  const maxPages = getDurableSourceDefinition(cursor.source).maxPagesPerChunk;
  const runChunk = () =>
    BrowserProfiles.withSession(() =>
      PausedChunkWait.around(() =>
        getDurableSourceFetcher(cursor.source)(cursor, {
          row52Run,
          deliveryStep,
          urgiisRun,
          urgiisTenantCode: runtimeOptions?.urgiisTenantCode,
          previousCursor,
          requestedAt,
          loadCheckpointState: runtimeOptions?.loadCheckpointState,
          loadUrgiisCensusSeed: runtimeOptions?.loadUrgiisCensusSeed,
          sourceContext: runtimeOptions?.sourceContext,
          weberbrothersDetailCache: runtimeOptions?.weberbrothersDetailCache,
          maxPages,
          onBatch,
          onYards,
          yardsByCode,
          vehiclesByVin,
        }),
      ),
    );
  const runWithGeo = () =>
    runtimeOptions?.autorecyclerOrgGeoStore
      ? AutorecyclerOrgGeoStoreContext.withStore(
          runtimeOptions.autorecyclerOrgGeoStore,
          runChunk,
        )
      : runChunk();
  const { result: fetched, wait } = runtimeOptions?.kernelUsageStore
    ? await KernelUsageStoreContext.withStore(
        runtimeOptions.kernelUsageStore,
        runWithGeo,
      )
    : await runWithGeo();
  return {
    ...fetched,
    ...(wait && fetched.status === "paused" ? { pausedWait: wait } : {}),
    yardChecks:
      fetched.yardChecks ??
      YardCheckPolicy.chunkReports(cursor.source, fetched.vehicles),
  };
}
