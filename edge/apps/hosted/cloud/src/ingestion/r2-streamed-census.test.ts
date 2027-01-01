import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { PgliteClient } from "@effect/sql-pglite";
import { CALTON_MINIMUM_INVENTORY, CALTON_YARD } from "@junkyard-index/crawlers/calton-yard";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { expect, test } from "bun:test";
import { Effect, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import type {
  CensusIdentity,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import {
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type TerminalSourceFailure,
} from "./census-driver.ts";
import { createSourceProgressStore } from "../ingestion-worker.ts";
import type { ChunkRunner } from "./container-client.ts";
import {
  IngestionDay,
  UNPLACED_LOCATION,
  type ChunkRequest,
  type ChunkResponse,
} from "./contracts.ts";
import { listKnownSourceYards, listSourceDays } from "./day-store.ts";
import {
  clearProgressCheckpoint,
  deleteBucketKeys,
  readCheckpointState,
  readProgressCheckpoint,
  readStreamedVehiclePart,
  readTerminalCursor,
  storeCheckpointState,
  storeProgressCheckpoint,
  storeStreamedVehiclePart,
  storeTerminalCursor,
  terminalCursorKey,
  type HandoffBucket,
  type HandoffSnapshot,
  type ProgressCheckpointV1,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import {
  CHECKPOINT_RESUME_ERROR,
  dueSources,
  formatStorageUnavailableCooldownError,
  INTERNAL_RETRY_DELAY_MS,
  MAX_STORAGE_UNAVAILABLE_DEFERRALS,
  STORAGE_UNAVAILABLE_COOLDOWN_MS,
} from "./schedule.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

useIngestionTestClock();

const makeYard = (
  source: CensusYard["source"],
  code: string,
  name: string,
  city = "Chicago",
  state = "IL",
): CensusYard => ({
  source,
  code,
  name,
  operator: name,
  address: "100 Main St",
  city,
  state,
  postalCode: "60601",
  lat: 41.88,
  lng: -87.63,
  websiteUrl: "https://example.invalid",
  phone: null,
  email: null,
});

const makeVehicle = (
  source: CensusVehicle["source"],
  locationCode: string,
  vinPrefix: string,
  index: number,
  availableDate: string,
): CensusVehicle => ({
  source,
  vin: `${vinPrefix}${String(index).padStart(17 - vinPrefix.length, "0")}`,
  year: 2018,
  make: "Honda",
  model: "Civic",
  color: "Silver",
  stockNumber: `STK-${locationCode}-${index}`,
  imageUrl: null,
  availableDate,
  locationCode,
  locationName: `Yard ${locationCode}`,
  locationCity: "Chicago",
  state: "Illinois",
  stateAbbr: "IL",
  lat: 41.88,
  lng: -87.63,
  section: null,
  row: "A1",
  space: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  trim: null,
  transmission: null,
});

const setupBaseSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createAcceptedCensusBaseline;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
  yield* createVehicleObservation;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
});

interface MockR2State {
  readonly objects: Map<string, string>;
  readonly bucket: HandoffBucket;
  readonly progressStore: ProgressCheckpointStore;
  readonly stats: {
    partPuts: number;
    partGets: number;
    manifestPuts: number;
    manifestGets: number;
    deletes: number;
  };
  readonly failNextPut: (predicate: (key: string) => boolean, remaining?: number) => void;
  readonly failNextGet: (predicate: (key: string) => boolean, remaining?: number) => void;
}

function createMockR2(): MockR2State {
  const objects = new Map<string, string>();
  const stats = { partPuts: 0, partGets: 0, manifestPuts: 0, manifestGets: 0, deletes: 0 };

  let failPutRule: { readonly predicate: (key: string) => boolean; remaining: number } | null =
    null;

  let failGetRule: { readonly predicate: (key: string) => boolean; remaining: number } | null =
    null;

  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.suspend(() => {
        if (failPutRule !== null && failPutRule.predicate(key)) {
          if (failPutRule.remaining > 0) {
            failPutRule.remaining -= 1;

            if (failPutRule.remaining === 0) failPutRule = null;
          }

          return Effect.fail(new Error(`Simulated R2 put failure on ${key}`));
        }

        if (key.includes("/parts/")) stats.partPuts += 1;
        else if (key.startsWith("progress/v2/")) stats.manifestPuts += 1;

        objects.set(key, value instanceof Uint8Array ? new TextDecoder().decode(value) : value);

        return Effect.succeed(null);
      }),
    get: (key) =>
      Effect.suspend(() => {
        if (key.includes("/parts/")) stats.partGets += 1;
        else if (key.startsWith("progress/v2/")) stats.manifestGets += 1;

        if (failGetRule !== null && failGetRule.predicate(key)) {
          if (failGetRule.remaining > 0) {
            failGetRule.remaining -= 1;

            if (failGetRule.remaining === 0) failGetRule = null;
          }

          return Effect.fail(new Error(`Simulated R2 get failure on ${key}`));
        }

        const text = objects.get(key);

        return Effect.succeed(text === undefined ? null : { text: () => Effect.succeed(text) });
      }),
    delete: (keys) =>
      Effect.sync(() => {
        const list = Array.isArray(keys) ? keys : [keys];
        stats.deletes += list.length;

        for (const key of list) objects.delete(key);
      }),
    list: (options) =>
      Effect.sync(() => {
        const prefix = options?.prefix ?? "";
        const matched: { readonly key: string }[] = [];

        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) matched.push({ key });
        }

        return { objects: matched, truncated: false };
      }),
  };

  const progressStore: ProgressCheckpointStore = {
    load: (day, source) => readProgressCheckpoint(bucket, day, source),
    save: (checkpoint) =>
      storeProgressCheckpoint(bucket, checkpoint).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    clear: (day, source, options) =>
      clearProgressCheckpoint(bucket, day, source, options).pipe(Effect.ignore),
    writePart: (key, vehicles) => storeStreamedVehiclePart(bucket, key, vehicles),
    readPart: (key) => readStreamedVehiclePart(bucket, key),
    deleteParts: (keys) => deleteBucketKeys(bucket, keys).pipe(Effect.ignore),
  };

  return {
    objects,
    bucket,
    progressStore,
    stats,
    failNextPut: (predicate, remaining = 1) => {
      failPutRule = { predicate, remaining };
    },
    failNextGet: (predicate, remaining = 1) => {
      failGetRule = { predicate, remaining };
    },
  };
}

/** Faithful reference implementation of origin/main's in-memory `vehiclesByVin`
 * + `buildCensusParts` driver logic for end-to-end Postgres parity checks. */
const runLegacyInMemoryReference = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly chunks: readonly ChunkResponse[];
  readonly startedAt: number;
}) {
  const { source, day, runId, chunks, startedAt } = params;
  const yardsByCode = new Map<string, CensusYard>();
  const vehiclesByVin = new Map<string, CensusVehicle>();
  const observedByKey = new Map<string, { vin: string; locationCode: string }>();

  let raw = 0;
  let processed = 0;
  let rejected = 0;
  let reportedDuplicates = 0;

  for (const chunk of chunks) {
    if (chunk.restart) {
      yardsByCode.clear();
      vehiclesByVin.clear();
      observedByKey.clear();
      raw = 0;
      processed = 0;
      rejected = 0;
      reportedDuplicates = 0;
    }

    for (const yard of chunk.yards) yardsByCode.set(yard.code, yard);

    for (const vehicle of chunk.vehicles) {
      if (!vehiclesByVin.has(vehicle.vin)) vehiclesByVin.set(vehicle.vin, vehicle);
    }

    for (const obs of chunk.observedVins) {
      const existing = vehiclesByVin.get(obs.vin);

      if (existing && existing.locationCode === obs.locationCode) continue;

      observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);
    }

    raw += chunk.raw;
    processed += chunk.processed;
    rejected += chunk.rejected;
    reportedDuplicates += chunk.duplicateVehicles;
  }

  const yards = [...yardsByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  const vehicles = [...vehiclesByVin.values()].sort((a, b) => a.vin.localeCompare(b.vin));
  const acceptedCodes = new Set(yards.map((y) => y.code));
  const [firstYard] = yards;

  if (!firstYard) throw new Error("Expected at least one yard");

  const observations = [...observedByKey.values()];
  const knownYards = yield* listKnownSourceYards(source);
  const placeable = knownYards.every((code) => acceptedCodes.has(code));
  const acceptedVins = new Set(placeable ? vehicles.map((v) => v.vin) : []);

  const extraObserved = observations.flatMap((o) => {
    if (acceptedCodes.has(o.locationCode)) return [o];

    return placeable && o.locationCode === UNPLACED_LOCATION && !acceptedVins.has(o.vin)
      ? [{ vin: o.vin, locationCode: firstYard.code }]
      : [];
  });

  const maxPerPart = 1000;
  const totalSlices = Math.max(1, Math.ceil(vehicles.length / maxPerPart));
  const totalProcessed = Math.max(processed, vehicles.length + rejected);
  const totalRaw = Math.max(raw, totalProcessed);
  const extraProcessed = totalProcessed - vehicles.length;
  const extraRaw = totalRaw - totalProcessed;
  const parts: CensusPart[] = [];

  for (let ordinal = 0; ordinal < totalSlices; ordinal += 1) {
    const slice = vehicles.slice(ordinal * maxPerPart, (ordinal + 1) * maxPerPart);
    const observedMap = new Map<string, { vin: string; locationCode: string }>();

    for (const vehicle of slice) {
      observedMap.set(`${vehicle.locationCode}\0${vehicle.vin}`, {
        vin: vehicle.vin,
        locationCode: vehicle.locationCode,
      });
    }

    if (ordinal === 0) {
      for (const obs of extraObserved) {
        observedMap.set(`${obs.locationCode}\0${obs.vin}`, obs);
      }
    }

    const partProcessed = slice.length + (ordinal === 0 ? extraProcessed : 0);
    const partRaw = partProcessed + (ordinal === 0 ? extraRaw : 0);

    const basePart: CensusPart = {
      ordinal,
      yards: ordinal === 0 ? yards : [],
      vehicles: slice,
      observed: [...observedMap.values()],
      raw: partRaw,
      processed: partProcessed,
      rejected: ordinal === 0 ? rejected : 0,
    };

    parts.push(
      ordinal === 0 && reportedDuplicates > 0 ? { ...basePart, reportedDuplicates } : basePart,
    );
  }

  const partDigests = parts.map(censusPartDigest);
  const [firstDigest, ...restDigests] = partDigests;

  if (!firstDigest) throw new Error("Expected at least one part digest");

  const closureSha256 = createHash("sha256")
    .update(JSON.stringify({ source, day, runId, parts: partDigests }))
    .digest("hex");

  const identity: CensusIdentity = { source, day, runId, closureSha256 };

  const allCodes = [...new Set([...acceptedCodes, ...knownYards])].sort((a, b) =>
    a.localeCompare(b),
  );

  const yardDispositions = allCodes.map((code) => ({
    code,
    disposition: acceptedCodes.has(code) ? ("accepted" as const) : ("preserved" as const),
  }));

  const [firstDisp, ...restDisp] = yardDispositions;

  if (!firstDisp) throw new Error("Expected at least one yard disposition");

  const planYards: CensusPlan["yards"] = [firstDisp, ...restDisp];
  const priorAccepted = yield* scopedSourcePrior(source, planYards);

  const expected: CensusPlan["expected"] =
    reportedDuplicates > 0
      ? {
          raw: totalRaw,
          processed: totalProcessed,
          rejected,
          unique: vehicles.length,
          reportedDuplicates,
        }
      : { raw: totalRaw, processed: totalProcessed, rejected, unique: vehicles.length };

  const plan: CensusPlan = {
    ...identity,
    startedAt,
    priorAccepted,
    parts: [firstDigest, ...restDigests],
    yards: planYards,
    expected,
  };

  yield* openSourceCensus(plan);

  for (const part of parts) yield* stageSourceCensusPart(identity, part);

  return yield* publishSourceCensus(identity);
});

const snapshotPostgresState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const vehicles = yield* sql`SELECT
    vin, source, location_code, year, make, model, stock_number,
    available_date, missing_since_at IS NULL AS present
    FROM inventory.vehicle
    ORDER BY vin COLLATE "C"`;

  const yards = yield* sql`SELECT
    source, code, name, city, state
    FROM inventory.yard
    ORDER BY source, code COLLATE "C"`;

  const publishedYards = yield* sql`SELECT
    source, code, disposition, accepted, observed
    FROM inventory.source_census_published_yard
    ORDER BY source, code COLLATE "C"`;

  const publications = yield* sql`SELECT
    source, yard, accepted, observed
    FROM inventory.crawl_publication
    ORDER BY source, yard COLLATE "C"`;

  const [defaultCount] = yield* sql<{ verified: boolean }>`
    SELECT search.verify_default_count() AS verified`;

  const [searchCount] = yield* sql<{ n: number }>`
    SELECT count(*)::integer AS n FROM search.vehicle`;

  return {
    vehicles,
    yards,
    publishedYards,
    publications,
    defaultCountVerified: defaultCount?.verified ?? false,
    searchCount: searchCount?.n ?? 0,
  };
});

interface ParityScenario {
  readonly name: string;
  readonly source: IngestionSource;
  readonly setupSource: Effect.Effect<void, unknown, SqlClient.SqlClient>;
  readonly chunks: readonly ChunkResponse[];
  readonly maxChunksPerPass?: number;
}

const buildParityScenarios = (day: typeof IngestionDay.Type, nowMs: number): ParityScenario[] => {
  const arrivalIso = new Date(nowMs - 86_400_000).toISOString();
  const yesterday = nowMs - 86_400_000;

  // 1. PYP: 5,100 vehicles across 2 yards, chunk.restart after part flush,
  //    batchContinuation slices, multi-yard observedVins + unplaced `*`.
  const pypY1 = makeYard("pyp", "pyp-tx-1", "LKQ Austin", "Austin", "TX");
  const pypY2 = makeYard("pyp", "pyp-tx-2", "LKQ Dallas", "Dallas", "TX");

  const pypStaleBeforeRestart = Array.from({ length: 1200 }, (_, i) =>
    makeVehicle("pyp", "pyp-tx-1", "1PYPSTALE", i + 1, arrivalIso),
  );

  const pypY1Cars = Array.from({ length: 2600 }, (_, i) =>
    makeVehicle("pyp", "pyp-tx-1", "1PYPY1CAR", i + 1, arrivalIso),
  );

  const pypY2Cars = Array.from({ length: 2500 }, (_, i) =>
    makeVehicle("pyp", "pyp-tx-2", "1PYPY2CAR", i + 1, arrivalIso),
  );

  const pypUnplacedCar = makeVehicle("pyp", "pyp-tx-1", "1PYPUNPLC", 1, arrivalIso);
  const pypMultiYardVin = pypY1Cars[0]?.vin ?? "1PYPY1CAR00000001";

  const pypChunks: ChunkResponse[] = [
    // Flushes 1 immutable R2 part (1000 cars) + 200 active before restart wipes it.
    {
      source: "pyp",
      status: "paused",
      terminal: false,
      cursor: { source: "pyp", storeIndex: 0, page: 1 },
      pagesProcessed: 1,
      raw: 1200,
      processed: 1200,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: pypStaleBeforeRestart,
      yards: [pypY1],
      observedVins: [{ vin: "1PYPSTALE00000001", locationCode: "pyp-tx-1" }],
      errors: [],
      retryAfterMs: 1000,
    },
    // chunk.restart clears vinYardIndex, streamedParts (marking stale key obsolete),
    // observedByKey, yardsByCode, and counters, then streams batchContinuation slices.
    {
      source: "pyp",
      status: "paused",
      terminal: false,
      restart: true,
      cursor: { source: "pyp", storeIndex: 0, page: 1 },
      pagesProcessed: 0,
      raw: 0,
      processed: 0,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: pypY1Cars.slice(0, 1500),
      yards: [],
      observedVins: [],
      errors: [],
      batchContinuation: { id: "pyp-batch-1", offset: 1500 },
    },
    {
      source: "pyp",
      status: "paused",
      terminal: false,
      cursor: { source: "pyp", storeIndex: 1, page: 0 },
      pagesProcessed: 2,
      raw: 2605,
      processed: 2605,
      rejected: 5,
      duplicateVehicles: 3,
      vehicles: pypY1Cars.slice(1500),
      yards: [pypY1],
      observedVins: [
        // Same-yard observation for accepted vehicle -> must be skipped by vinYardIndex
        { vin: pypMultiYardVin, locationCode: "pyp-tx-1" },
        // Multi-yard observation for accepted vehicle at yard 2 -> must be KEPT!
        { vin: pypMultiYardVin, locationCode: "pyp-tx-2" },
        // Unplaced VIN -> must be placed onto first accepted yard at completion
        { vin: pypUnplacedCar.vin, locationCode: UNPLACED_LOCATION },
      ],
      errors: [],
      retryAfterMs: 1000,
    },
    {
      source: "pyp",
      status: "complete",
      terminal: true,
      cursor: { source: "pyp", storeIndex: 2, page: 0 },
      pagesProcessed: 2,
      raw: 2500,
      processed: 2500,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: pypY2Cars,
      yards: [pypY2],
      observedVins: [],
      errors: [],
    },
  ];

  // 2. Calton: 4,200 vehicles (> CALTON_MINIMUM_INVENTORY = 4183), >1 MiB gzip-packed cursor,
  //    multi-pass cooldown + unplaced `*` VIN.
  const caltonYard: CensusYard = { ...CALTON_YARD };
  const caltonCount = Math.max(CALTON_MINIMUM_INVENTORY + 17, 4200);

  const caltonCars = Array.from({ length: caltonCount }, (_, i) =>
    makeVehicle("calton", CALTON_YARD.code, "1CALTONCR", i + 1, arrivalIso),
  );

  const caltonUnplacedCar = makeVehicle("calton", CALTON_YARD.code, "1CALTUNPL", 1, arrivalIso);

  const packedCaltonMidCursor =
    "gzip:" +
    gzipSync(
      JSON.stringify({ source: "calton", phase: "models", pad: "m".repeat(1200 * 1024) }),
    ).toString("base64");

  const packedCaltonTerminalCursor =
    "gzip:" +
    gzipSync(
      JSON.stringify({ source: "calton", phase: "complete", pad: "t".repeat(1200 * 1024) }),
    ).toString("base64");

  const caltonChunks: ChunkResponse[] = [
    {
      source: "calton",
      status: "paused",
      terminal: false,
      cursor: packedCaltonMidCursor,
      pagesProcessed: 120,
      raw: 2100,
      processed: 2100,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: caltonCars.slice(0, 2100),
      yards: [caltonYard],
      observedVins: [{ vin: caltonUnplacedCar.vin, locationCode: UNPLACED_LOCATION }],
      errors: [],
      retryAfterMs: 1000,
    },
    {
      source: "calton",
      status: "complete",
      terminal: true,
      cursor: packedCaltonTerminalCursor,
      pagesProcessed: 120,
      raw: caltonCount - 2100 + 2,
      processed: caltonCount - 2100 + 2,
      rejected: 2,
      duplicateVehicles: 1,
      vehicles: caltonCars.slice(2100),
      yards: [caltonYard],
      observedVins: [],
      errors: [],
    },
  ];

  // 3. Hollander Stores: 2 real qualified yards accepted, remaining preserved,
  //    >2,200 vehicles, multi-yard observedVins + unplaced `*` (must stay unplaced
  //    because preserved yards exist!).
  const [holY1Raw, holY2Raw] = HOLLANDER_YARDS;

  if (!holY1Raw || !holY2Raw) throw new Error("Expected at least 2 Hollander yards");

  const toCensusYard = (raw: (typeof HOLLANDER_YARDS)[number]): CensusYard => ({
    source: "hollanderstores",
    code: raw.code,
    name: raw.name,
    operator: raw.operator,
    address: raw.address,
    city: raw.city,
    state: raw.state,
    postalCode: raw.postalCode,
    lat: raw.lat,
    lng: raw.lng,
    websiteUrl: raw.websiteUrl,
    phone: raw.phone,
    email: raw.email,
  });

  const holY1 = toCensusYard(holY1Raw);
  const holY2 = toCensusYard(holY2Raw);
  const holY1Count = Math.max(holY1Raw.minimum + 100, 1150);
  const holY2Count = Math.max(holY2Raw.minimum + 100, 1150);

  const holY1Cars = Array.from({ length: holY1Count }, (_, i) =>
    makeVehicle("hollanderstores", holY1.code, "1HOLY1CAR", i + 1, arrivalIso),
  );

  const holY2Cars = Array.from({ length: holY2Count }, (_, i) =>
    makeVehicle("hollanderstores", holY2.code, "1HOLY2CAR", i + 1, arrivalIso),
  );

  const holMultiVin = holY1Cars[10]?.vin ?? "1HOLY1CAR00000011";

  const holChunks: ChunkResponse[] = [
    {
      source: "hollanderstores",
      status: "paused",
      terminal: false,
      cursor: { source: "hollanderstores", phase: "yard", yard: 1 },
      pagesProcessed: 15,
      raw: holY1Count,
      processed: holY1Count,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: holY1Cars,
      yards: [holY1],
      observedVins: [
        { vin: holMultiVin, locationCode: holY1.code },
        { vin: holMultiVin, locationCode: holY2.code },
        // Preserved yards exist in HOLLANDER_YARDS, so unplaced `*` must NOT be placed.
        { vin: "1HOLPRESERVED0001", locationCode: UNPLACED_LOCATION },
      ],
      errors: [],
      retryAfterMs: 1000,
    },
    {
      source: "hollanderstores",
      status: "complete",
      terminal: true,
      cursor: { source: "hollanderstores", phase: "complete" },
      pagesProcessed: 15,
      raw: holY2Count,
      processed: holY2Count,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: holY2Cars,
      yards: [holY2],
      observedVins: [],
      errors: [],
    },
  ];

  // 4. URG: higgins (1,150 >= 1,100) + chucks (950 >= 900), >1 MiB packed cursor,
  //    multi-yard observedVins + unplaced `*` VIN.
  const urgHiggins = makeYard("urgiis", "higgins", "Higgins Auto Parts", "Atlanta", "GA");
  const urgChucks = makeYard("urgiis", "chucks", "Chuck's Auto Salvage", "Macon", "GA");

  const urgHigginsCars = Array.from({ length: 1150 }, (_, i) =>
    makeVehicle("urgiis", "higgins", "1URGHIGGN", i + 1, arrivalIso),
  );

  const urgChucksCars = Array.from({ length: 950 }, (_, i) =>
    makeVehicle("urgiis", "chucks", "1URGCHUCK", i + 1, arrivalIso),
  );

  const urgUnplacedCar = makeVehicle("urgiis", "higgins", "1URGUNPLC", 1, arrivalIso);

  const packedUrgCursor =
    "gzip:" +
    gzipSync(
      JSON.stringify({ source: "urgiis", phase: "crawl", evidence: "u".repeat(1200 * 1024) }),
    ).toString("base64");

  const urgChunks: ChunkResponse[] = [
    {
      source: "urgiis",
      status: "paused",
      terminal: false,
      cursor: packedUrgCursor,
      pagesProcessed: 10,
      raw: 1150,
      processed: 1150,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: urgHigginsCars,
      yards: [urgHiggins],
      observedVins: [
        { vin: urgHigginsCars[0]?.vin ?? "1URGHIGGN00000001", locationCode: "chucks" },
        { vin: urgUnplacedCar.vin, locationCode: UNPLACED_LOCATION },
      ],
      errors: [],
      retryAfterMs: 1000,
    },
    {
      source: "urgiis",
      status: "complete",
      terminal: true,
      cursor: { source: "urgiis", phase: "complete" },
      pagesProcessed: 10,
      raw: 950,
      processed: 950,
      rejected: 0,
      duplicateVehicles: 0,
      vehicles: urgChucksCars,
      yards: [urgChucks],
      observedVins: [],
      errors: [],
    },
  ];

  return [
    {
      name: "pyp",
      source: "pyp",
      chunks: pypChunks,
      setupSource: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedSourceCensusBaseline({
          source: "pyp",
          runId: "prev-pyp",
          publishedAt: yesterday,
          accepted: 5100,
          sha256: "1".repeat(64),
          yards: [
            { code: "pyp-tx-1", accepted: 2600 },
            { code: "pyp-tx-2", accepted: 2500 },
          ],
        });
        yield* sql.withTransaction(
          reconcileYardInventory(
            { yards: [pypY1], vehicles: [pypUnplacedCar], observedVins: [pypUnplacedCar.vin] },
            yesterday,
            { source: "pyp", code: pypY1.code, keepsOwner: () => false },
          ),
        );
      }),
    },
    {
      name: "calton",
      source: "calton",
      chunks: caltonChunks,
      setupSource: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedSourceCensusBaseline({
          source: "calton",
          runId: "prev-calton",
          publishedAt: yesterday,
          accepted: caltonCount,
          sha256: "2".repeat(64),
          yards: [{ code: CALTON_YARD.code, accepted: caltonCount }],
        });
        yield* sql.withTransaction(
          reconcileYardInventory(
            {
              yards: [caltonYard],
              vehicles: [caltonUnplacedCar],
              observedVins: [caltonUnplacedCar.vin],
            },
            yesterday,
            { source: "calton", code: caltonYard.code, keepsOwner: () => false },
          ),
        );
      }),
    },
    {
      name: "hollanderstores",
      source: "hollanderstores",
      chunks: holChunks,
      setupSource: seedSourceCensusBaseline({
        source: "hollanderstores",
        runId: "prev-hol",
        publishedAt: yesterday,
        accepted: HOLLANDER_YARDS.reduce((sum, y) => sum + y.minimum, 0),
        sha256: "3".repeat(64),
        yards: HOLLANDER_YARDS.map((y) => ({ code: y.code, accepted: y.minimum })),
      }),
    },
    {
      name: "urgiis",
      source: "urgiis",
      chunks: urgChunks,
      setupSource: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "prev-urg",
          publishedAt: yesterday,
          accepted: 2100,
          sha256: "4".repeat(64),
          yards: [
            { code: "higgins", accepted: 1150 },
            { code: "chucks", accepted: 950 },
          ],
        });
        yield* sql.withTransaction(
          reconcileYardInventory(
            {
              yards: [urgHiggins],
              vehicles: [urgUnplacedCar],
              observedVins: [urgUnplacedCar.vin],
            },
            yesterday,
            { source: "urgiis", code: urgHiggins.code, keepsOwner: () => false },
          ),
        );
      }),
    },
  ];
};

test("old vs new end-to-end parity across pyp, calton, hollanderstores, and urgiis in disposable Postgres", async () => {
  const nowMs = Date.now();
  const day = IngestionDay.make(new Date(nowMs).toISOString().slice(0, 10));
  const scenarios = buildParityScenarios(day, nowMs);

  for (const scenario of scenarios) {
    // 1. Run reference origin/main in-memory logic against disposable Postgres #1.
    const legacy = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupBaseSchema;
        yield* scenario.setupSource;

        const receipt = yield* runLegacyInMemoryReference({
          source: scenario.source,
          day,
          runId: `legacy-${scenario.name}`,
          chunks: scenario.chunks,
          startedAt: nowMs,
        });

        const state = yield* snapshotPostgresState;

        return { receipt, state };
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    // 2. Run new R2-streamed census-driver against disposable Postgres #2 across multiple passes.
    const streamed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupBaseSchema;
        yield* scenario.setupSource;
        const sql = yield* SqlClient.SqlClient;
        const r2 = createMockR2();
        const handoffs: HandoffSnapshot[] = [];
        const terminalCursors: TerminalCursorRecord[] = [];
        let cursorIdx = 0;

        const runner: ChunkRunner = {
          runChunk: () => {
            const next = scenario.chunks[cursorIdx];

            if (!next) return Effect.die(new Error(`Unexpected extra chunk for ${scenario.name}`));

            cursorIdx += 1;

            return Effect.succeed(next);
          },
        };

        let outcome = yield* runSourceDailyIngestion({
          source: scenario.source,
          day,
          runId: `streamed-${scenario.name}-pass-0`,
          runner,
          progressStore: r2.progressStore,
          onPublished: (snapshot) => Effect.sync(() => void handoffs.push(snapshot)),
          onTerminalCursor: (record) => Effect.sync(() => void terminalCursors.push(record)),
        });

        let pass = 1;

        while (outcome.status === "held" && pass < 10) {
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = last_started_at - 120000,
                last_completed_at = last_completed_at - 120000
            WHERE source = ${scenario.source} AND day = ${day}::date`;

          outcome = yield* runSourceDailyIngestion({
            source: scenario.source,
            day,
            runId: `streamed-${scenario.name}-pass-${pass}`,
            runner,
            progressStore: r2.progressStore,
            onPublished: (snapshot) => Effect.sync(() => void handoffs.push(snapshot)),
            onTerminalCursor: (record) => Effect.sync(() => void terminalCursors.push(record)),
          });
          pass += 1;
        }

        const state = yield* snapshotPostgresState;

        return { outcome, state, r2, handoffs, terminalCursors };
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(streamed.outcome).toMatchObject({
      status: "published",
      accepted: legacy.receipt.accepted,
      observed: legacy.receipt.observed,
      yards: legacy.receipt.yards,
    });

    // Exact database state parity (vehicles, yards, observations, publications, search count).
    expect(streamed.state.defaultCountVerified).toBe(true);
    expect(streamed.state).toEqual(legacy.state);

    // Streamed parts were actually written to R2 and completely cleaned up after publish.
    expect(streamed.r2.stats.partPuts).toBeGreaterThanOrEqual(2);
    expect(streamed.r2.objects.size).toBe(0);

    // Inline <20k publishes still emit HandoffSnapshot with sorted vehicles and terminal cursor.
    expect(streamed.handoffs).toHaveLength(1);
    expect(streamed.handoffs[0]?.uniqueVehicles).toBe(legacy.receipt.accepted);
    expect(streamed.terminalCursors).toHaveLength(1);
  }
}, 120_000);

// ---------------------------------------------------------------------------
// Crash-Recovery Suite (a, b, c, d) + Unplaced SQL Hold + Integrity + v1->v2
// ---------------------------------------------------------------------------

test("crash (a): crash after R2 parts written, before manifest saved loses/duplicates zero vehicles and sweeps orphans", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2500,
        sha256: "a".repeat(64),
        yards: [{ code: "chicago", accepted: 2500 }],
      });

      const vehicles = Array.from({ length: 2500 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROCRSH", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      // Fail the manifest write on Pass 1 AFTER the 1,500-vehicle chunk flushes part-0 to R2.
      r2.failNextPut((key) => key === `progress/v2/${day}/aero.json`);

      const runner: ChunkRunner = {
        runChunk: (req: ChunkRequest) => {
          if (req.cursor === undefined) {
            return Effect.succeed({
              source: "aero",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 1500,
              processed: 1500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: vehicles.slice(0, 1500),
              yards: [yard],
              observedVins: [],
              errors: [],
              retryAfterMs: 1000,
            });
          }

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 2 },
            pagesProcessed: 1,
            raw: 1000,
            processed: 1000,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: vehicles.slice(1500),
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "crash-a-pass-1",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass1.status).toBe("held");
      // Part 0 was written to R2 under crash-a-pass-1, but the manifest was NOT saved.
      expect(r2.objects.has(`progress/v2/${day}/aero.json`)).toBe(false);
      const orphanKeys = [...r2.objects.keys()].filter((k) => k.includes("/parts/crash-a-pass-1-"));
      expect(orphanKeys).toHaveLength(1);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      // Pass 2 starts cleanly from cursor=undefined (since manifest wasn't saved),
      // writes fresh immutable keys for crash-a-pass-2, and Pass 3 completes.
      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "crash-a-pass-2",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass2.status).toBe("held");
      expect(r2.objects.has(`progress/v2/${day}/aero.json`)).toBe(true);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass3 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "crash-a-pass-3",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass3).toMatchObject({
        status: "published",
        accepted: 2500,
        observed: 2500,
        yards: 1,
      });
      // Every R2 object (including crash-a-pass-1's orphaned part!) was swept on clear().
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("crash (b1): crash mid-staging resumes idempotently without re-reading already-staged R2 parts", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const { pglite } = yield* PgliteClient.PgliteClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2500,
        sha256: "b".repeat(64),
        yards: [{ code: "chicago", accepted: 2500 }],
      });

      const vehicles = Array.from({ length: 2500 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROB1CR", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      let stageInserts = 0;
      let crashOnThirdPart = true;
      const rawQuery = pglite.query.bind(pglite);

      pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
        const [stmt] = args;

        if (/INSERT INTO inventory\.source_census_part/u.test(stmt)) {
          stageInserts += 1;

          if (crashOnThirdPart && stageInserts === 3) {
            crashOnThirdPart = false;
            throw Object.assign(new Error("Connection terminated mid-staging"), { code: "08006" });
          }
        }

        return rawQuery<T>(...args);
      };

      let crawls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          crawls += 1;

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: 2500,
            processed: 2500,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "mid-stage-1",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass1).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
      expect(crawls).toBe(1);

      // Parts 0 and 1 succeeded in Postgres; part 2 failed. All 3 R2 parts remain intact.
      const stagedCount = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.source_census_part WHERE run_id = 'mid-stage-1'`;

      expect(stagedCount[0]?.n).toBe(2);
      const partGetsBeforeResume = r2.stats.partGets;

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "mid-stage-2",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass2).toMatchObject({
        status: "published",
        accepted: 2500,
        observed: 2500,
        yards: 1,
      });
      expect(crawls).toBe(1);
      // Only part 2 was read from R2 on resume (parts 0 and 1 were skipped via stagedOrdinals!).
      expect(r2.stats.partGets - partGetsBeforeResume).toBe(1);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("crash (b2 & b3): priorAccepted change mid-staging and after deferred staging re-opens a new CensusPlan using preserved R2 parts", async () => {
  for (const mode of ["mid-staging", "deferred-staged"] as const) {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupBaseSchema;
        const sql = yield* SqlClient.SqlClient;
        const { pglite } = yield* PgliteClient.PgliteClient;
        const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
        const yesterday = Date.now() - 86_400_000;
        const arrivalIso = new Date(yesterday).toISOString();
        const urgYard = makeYard("urgiis", "higgins", "Higgins Auto Parts", "Atlanta", "GA");
        const aeroYard = makeYard("aero", "chicago", "Aero Auto Parts");

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "prev-aero",
          publishedAt: yesterday,
          accepted: 600,
          sha256: "a".repeat(64),
          yards: [{ code: "chicago", accepted: 600 }],
        });

        yield* seedSourceCensusBaseline({
          source: "urgiis",
          runId: "prev-urg",
          publishedAt: yesterday,
          accepted: 1200,
          sha256: "f".repeat(64),
          yards: [{ code: "higgins", accepted: 1200 }],
        });

        const urgCars = Array.from({ length: 1200 }, (_, i) =>
          makeVehicle("urgiis", "higgins", "1URGPRIOR", i + 1, arrivalIso),
        );

        // Seed yesterday's live URG inventory so scopedSourcePrior starts at 1200.
        yield* sql.withTransaction(
          reconcileYardInventory(
            { yards: [urgYard], vehicles: urgCars, observedVins: urgCars.map((v) => v.vin) },
            yesterday,
            { source: "urgiis", code: "higgins", keepsOwner: () => false },
          ),
        );

        const r2 = createMockR2();
        let stageInserts = 0;
        let failSecondPart = mode === "mid-staging";
        const rawQuery = pglite.query.bind(pglite);

        pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
          const [stmt] = args;

          if (failSecondPart && /INSERT INTO inventory\.source_census_part/u.test(stmt)) {
            stageInserts += 1;

            if (stageInserts === 2) {
              failSecondPart = false;
              throw Object.assign(new Error("Connection dropped mid-staging"), { code: "08006" });
            }
          }

          return rawQuery<T>(...args);
        };

        let urgCrawls = 0;

        const urgRunner: ChunkRunner = {
          runChunk: () => {
            urgCrawls += 1;

            return Effect.succeed({
              source: "urgiis",
              status: "complete",
              terminal: true,
              cursor: { source: "urgiis", phase: "complete" },
              pagesProcessed: 1,
              raw: 1200,
              processed: 1200,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: urgCars,
              yards: [urgYard],
              observedVins: [],
              errors: [],
            });
          },
        };

        const pass1Params =
          mode === "deferred-staged"
            ? {
                source: "urgiis" as const,
                day,
                runId: "urg-prior-1",
                runner: urgRunner,
                progressStore: r2.progressStore,
                deadlineMs: Date.now() - 1,
              }
            : {
                source: "urgiis" as const,
                day,
                runId: "urg-prior-1",
                runner: urgRunner,
                progressStore: r2.progressStore,
              };

        const pass1 = yield* runSourceDailyIngestion(pass1Params);
        expect(pass1.status).toBe("held");
        expect(urgCrawls).toBe(1);

        const checkpointReadAfterPass1 = yield* r2.progressStore.load(day, "urgiis");

        const checkpointAfterPass1 =
          checkpointReadAfterPass1.status === "found" ? checkpointReadAfterPass1.checkpoint : null;

        expect(checkpointAfterPass1?.version).toBe(2);

        if (checkpointAfterPass1?.version === 2) {
          expect(checkpointAfterPass1.streamedParts).toHaveLength(2);

          if (mode === "deferred-staged") expect(checkpointAfterPass1.staged).toBe(true);
        }

        // Higher-priority source `aero` takes one of URG's VINs, dropping URG's priorAccepted from 1200 -> 1199.
        const stolenVin = urgCars[0]?.vin ?? "1URGPRIOR00000001";

        const aeroCars = Array.from({ length: 600 }, (_, i) => {
          const base = makeVehicle("aero", "chicago", "1AEROTAKN", i + 1, new Date().toISOString());

          return i === 0 ? { ...base, vin: stolenVin } : base;
        });

        const sibling = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: "aero-sibling",
          runner: {
            runChunk: () =>
              Effect.succeed({
                source: "aero",
                status: "complete",
                terminal: true,
                cursor: { done: true },
                pagesProcessed: 1,
                raw: 600,
                processed: 600,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: aeroCars,
                yards: [aeroYard],
                observedVins: [],
                errors: [],
              }),
          },
        });

        expect(sibling.status).toBe("published");

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 120000,
              last_completed_at = last_completed_at - 120000
          WHERE source = 'urgiis' AND day = ${day}::date`;

        // Pass 2 detects priorAccepted changed, re-opens a new CensusPlan under `urg-prior-2`,
        // re-stages BOTH preserved R2 parts + metadata part, and publishes cleanly!
        const pass2 = yield* runSourceDailyIngestion({
          source: "urgiis",
          day,
          runId: "urg-prior-2",
          runner: urgRunner,
          progressStore: r2.progressStore,
        });

        expect(pass2).toMatchObject({ status: "published", accepted: 1200, yards: 1 });
        expect(urgCrawls).toBe(1);
        expect(r2.objects.size).toBe(0);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }
}, 60_000);

test("crash (c): deferred pendingPublish keeps R2 parts until publishSourceCensus commits and clears them afterward", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2200,
        sha256: "c".repeat(64),
        yards: [{ code: "chicago", accepted: 2200 }],
      });

      const vehicles = Array.from({ length: 2200 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AERODEFR", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const cursors: TerminalCursorRecord[] = [];
      let crawls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          crawls += 1;

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 99 },
            pagesProcessed: 1,
            raw: 2200,
            processed: 2200,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "defer-c-1",
        deadlineMs: Date.now() - 1,
        runner,
        progressStore: r2.progressStore,
        onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
      });

      expect(pass1).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
      expect(crawls).toBe(1);
      expect(cursors).toEqual([]);

      // All 3 streamed R2 parts + v2 manifest MUST stay alive until publishSourceCensus commits.
      const savedRead = yield* r2.progressStore.load(day, "aero");
      const saved = savedRead.status === "found" ? savedRead.checkpoint : null;
      expect(saved?.version).toBe(2);

      if (saved?.version === 2) {
        expect(saved.staged).toBe(true);
        expect(saved.pendingPublish?.runId).toBe("defer-c-1");
        expect(saved.streamedParts).toHaveLength(3);

        for (const part of saved.streamedParts) {
          expect(r2.objects.has(part.key)).toBe(true);
        }
      }

      const partGetsBeforeCommit = r2.stats.partGets;

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "defer-c-2",
        runner: {
          runChunk: () => Effect.die(new Error("Chunk runner must not run on deferred publish")),
        },
        progressStore: r2.progressStore,
        onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
      });

      expect(pass2).toMatchObject({
        status: "published",
        accepted: 2200,
        observed: 2200,
        yards: 1,
      });
      // Deferred commit needed 0 R2 part reads and cleaned up every R2 part + manifest.
      expect(r2.stats.partGets).toBe(partGetsBeforeCommit);
      expect(r2.objects.size).toBe(0);
      expect(cursors).toMatchObject([{ runId: "defer-c-1", terminalCursor: { page: 99 } }]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("crash (d): crash after publishSourceCensus commits and before checkpoint/parts clear reconciles idempotently without double-publishing", async () => {
  for (const deferred of [false, true]) {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupBaseSchema;
        const sql = yield* SqlClient.SqlClient;
        const { pglite } = yield* PgliteClient.PgliteClient;
        const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
        const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
        const yard = makeYard("aero", "chicago", "Aero Auto Parts");

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "prev-aero",
          publishedAt: Date.now() - 86_400_000,
          accepted: 1500,
          sha256: "d".repeat(64),
          yards: [{ code: "chicago", accepted: 1500 }],
        });

        const vehicles = Array.from({ length: 1500 }, (_, i) =>
          makeVehicle("aero", "chicago", "1AEROLOSt", i + 1, arrivalIso),
        );

        const r2 = createMockR2();
        const cursors: TerminalCursorRecord[] = [];
        let dropCommitReply = !deferred;
        let sawReceiptUpdate = false;
        const rawQuery = pglite.query.bind(pglite);

        pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
          const [stmt] = args;

          if (/UPDATE inventory\.source_census SET receipt/u.test(stmt)) sawReceiptUpdate = true;

          if (dropCommitReply && sawReceiptUpdate && /^COMMIT$/iu.test(stmt.trim())) {
            dropCommitReply = false;
            await rawQuery<T>(...args);
            throw Object.assign(new Error("Lost commit reply"), { code: "08006" });
          }

          return rawQuery<T>(...args);
        };

        let crawls = 0;

        const runner: ChunkRunner = {
          runChunk: () => {
            crawls += 1;

            return Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { page: 7 },
              pagesProcessed: 1,
              raw: 1500,
              processed: 1500,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        };

        if (deferred) {
          const stagePass = yield* runSourceDailyIngestion({
            source: "aero",
            day,
            runId: "lost-1",
            deadlineMs: Date.now() - 1,
            runner,
            progressStore: r2.progressStore,
            onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
          });

          expect(stagePass.status).toBe("held");
          yield* sql`UPDATE inventory.ingestion_source_day
            SET last_started_at = last_started_at - 120000,
                last_completed_at = last_completed_at - 120000
            WHERE source = 'aero' AND day = ${day}::date`;
          dropCommitReply = true;
        }

        const commitPass = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: deferred ? "lost-2" : "lost-1",
          runner,
          progressStore: r2.progressStore,
          onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
        });

        expect(commitPass.status).toBe("held");
        // Receipt committed in Postgres, yet checkpoint + R2 parts still exist!
        expect(r2.objects.size).toBeGreaterThanOrEqual(3);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 120000,
              last_completed_at = last_completed_at - 120000
          WHERE source = 'aero' AND day = ${day}::date`;

        const recoveryPass = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: "lost-recover",
          runner,
          progressStore: r2.progressStore,
          onTerminalCursor: (record) => Effect.sync(() => void cursors.push(record)),
        });

        expect(recoveryPass).toMatchObject({
          status: "published",
          accepted: 1500,
          observed: 1500,
          yards: 1,
        });
        expect(crawls).toBe(1);
        expect(r2.objects.size).toBe(0);
        expect(cursors).toMatchObject([{ runId: "lost-1", terminalCursor: { page: 7 } }]);

        const [counts] = yield* sql<{ receipts: number; publications: number }>`
          SELECT (SELECT count(*)::integer FROM inventory.source_census WHERE receipt IS NOT NULL) AS receipts,
                 (SELECT count(*)::integer FROM inventory.crawl_publication) AS publications`;

        expect(counts).toEqual({ receipts: 1, publications: 1 });

        // A subsequent run recognizes already_published and does not double-publish.
        const replay = yield* runSourceDailyIngestion({
          source: "aero",
          day,
          runId: "lost-replay",
          runner,
          progressStore: r2.progressStore,
        });

        expect(replay.status).toBe("already_published");
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }
}, 45_000);

test("unplaced VIN (*) listKnownSourceYards SQL failure holds finished v2 crawl with vinYards and publishes cleanly on retry", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const { pglite } = yield* PgliteClient.PgliteClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const yesterday = Date.now() - 86_400_000;
      const arrivalIso = new Date(yesterday).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: yesterday,
        accepted: 1200,
        sha256: "e".repeat(64),
        yards: [{ code: "chicago", accepted: 1200 }],
      });

      const unplacedCar = makeVehicle("aero", "chicago", "1AEROUNPL", 1, arrivalIso);
      yield* sql.withTransaction(
        reconcileYardInventory(
          { yards: [yard], vehicles: [unplacedCar], observedVins: [unplacedCar.vin] },
          yesterday,
          { source: "aero", code: "chicago", keepsOwner: () => false },
        ),
      );

      const vehicles = Array.from({ length: 1200 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROKNWN", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      let failKnownYards = true;
      const rawQuery = pglite.query.bind(pglite);

      pglite.query = async <T>(...args: Parameters<typeof rawQuery>) => {
        const [stmt] = args;

        if (failKnownYards && /jsonb_array_elements\(b\.yard_counts\)/u.test(stmt)) {
          failKnownYards = false;
          throw Object.assign(new Error("Known yards lookup timed out"), { code: "08006" });
        }

        return rawQuery<T>(...args);
      };

      let crawls = 0;

      const runner: ChunkRunner = {
        runChunk: () => {
          crawls += 1;

          return Effect.succeed({
            source: "aero",
            status: "complete",
            terminal: true,
            cursor: { page: 1 },
            pagesProcessed: 1,
            raw: 1200,
            processed: 1200,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: [
              // Accepted VIN also sent unplaced -> must NOT duplicate
              { vin: vehicles[0]?.vin ?? "1AEROKNWN00000001", locationCode: UNPLACED_LOCATION },
              // Truly unplaced prior VIN -> must stay present!
              { vin: unplacedCar.vin, locationCode: UNPLACED_LOCATION },
            ],
            errors: [],
          });
        },
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "unplaced-1",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass1.status).toBe("held");
      const heldRead = yield* r2.progressStore.load(day, "aero");
      const held = heldRead.status === "found" ? heldRead.checkpoint : null;
      expect(held?.version).toBe(2);

      if (held?.version === 2) {
        expect(held.streamedParts).toHaveLength(2);
        expect(held.observed.some((o) => o.locationCode === UNPLACED_LOCATION)).toBe(true);
        expect(held.vinYards.length).toBeGreaterThan(0);
      }

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "unplaced-2",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass2).toMatchObject({
        status: "published",
        accepted: 1200,
        observed: 1201,
        yards: 1,
      });
      expect(crawls).toBe(1);
      expect(r2.objects.size).toBe(0);

      const [present] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle WHERE missing_since_at IS NULL`;

      expect(present?.n).toBe(1201);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("corrupted or tampered immutable R2 part fails closed without publishing a partial census", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 1500,
        sha256: "f".repeat(64),
        yards: [{ code: "chicago", accepted: 1500 }],
      });

      const vehicles = Array.from({ length: 1500 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROTAMP", i + 1, arrivalIso),
      );

      const r2 = createMockR2();

      const runner: ChunkRunner = {
        runChunk: (req) =>
          Effect.succeed(
            req.cursor === undefined
              ? {
                  source: "aero",
                  status: "paused",
                  terminal: false,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 1100,
                  processed: 1100,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(0, 1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                  retryAfterMs: 1000,
                }
              : {
                  source: "aero",
                  status: "complete",
                  terminal: true,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 400,
                  processed: 400,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                },
          ),
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "tamper-1",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass1.status).toBe("held");
      const savedRead = yield* r2.progressStore.load(day, "aero");
      const saved = savedRead.status === "found" ? savedRead.checkpoint : null;
      expect(saved?.version).toBe(2);

      // Tamper with the flushed R2 part's vehicle content (same length, different VIN).
      if (saved?.version === 2) {
        const part0Key = saved.streamedParts[0]?.key;

        if (!part0Key) throw new Error("Expected streamed part 0");

        const tampered = vehicles
          .slice(0, 1000)
          .map((v, idx) => (idx === 0 ? { ...v, model: "TamperedModel" } : v));

        r2.objects.set(part0Key, JSON.stringify(tampered));
      }

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "tamper-2",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass2).toMatchObject({
        status: "held",
        error: expect.stringContaining("failed digest verification"),
      });
      expect(r2.objects.size).toBe(0);

      const [receipts] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.source_census WHERE receipt IS NOT NULL`;

      expect(receipts?.n).toBe(0);

      // After retry backoff, source crawls fresh and publishes cleanly.
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 7200000,
            last_completed_at = last_completed_at - 7200000
        WHERE source = 'aero' AND day = ${day}::date`;

      expect(
        dueSources({
          days: yield* listSourceDays(day),
          enabledSources: ["aero"],
          pausedSources: new Set(),
          nowMs: Date.now(),
        }),
      ).toEqual(["aero"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("forward compatibility: new streamed driver seamlessly resumes a legacy v1 sharded checkpoint with exact vinYardIndex semantics", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yardA = makeYard("aero", "chicago", "Aero Chicago");
      const yardB = makeYard("aero", "rockford", "Aero Rockford");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2200,
        sha256: "9".repeat(64),
        yards: [
          { code: "chicago", accepted: 1200 },
          { code: "rockford", accepted: 1000 },
        ],
      });

      const chunk1Cars = Array.from({ length: 1200 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROLEG1", i + 1, arrivalIso),
      );

      const chunk2Cars = Array.from({ length: 1000 }, (_, i) =>
        makeVehicle("aero", "rockford", "1AEROLEG2", i + 1, arrivalIso),
      );

      const r2 = createMockR2();

      // Seed a legacy v1 sharded checkpoint (partSize=500 -> .part-0.json, .part-1.json, .part-2.json).
      const legacyV1: ProgressCheckpointV1 = {
        version: 1,
        source: "aero",
        day,
        crawlStartedAt: Date.now() - 60_000,
        cursor: { page: 1 },
        pagesProcessed: 1,
        raw: 1200,
        processed: 1200,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [yardA],
        vehicles: chunk1Cars,
        observed: [],
      };

      yield* storeProgressCheckpoint(r2.bucket, legacyV1, 500);
      expect(r2.objects.has(`progress/v2/${day}/aero.part-0.json`)).toBe(true);
      expect(r2.objects.has(`progress/v2/${day}/aero.part-1.json`)).toBe(true);
      expect(r2.objects.has(`progress/v2/${day}/aero.part-2.json`)).toBe(true);

      const multiYardVin = chunk1Cars[0]?.vin ?? "1AEROLEG100000001";

      const outcome = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "upgrade-v1-to-v2",
        progressStore: r2.progressStore,
        runner: {
          runChunk: (req) => {
            expect(req.cursor).toEqual({ page: 1 });

            return Effect.succeed({
              source: "aero",
              status: "complete",
              terminal: true,
              cursor: { page: 2 },
              pagesProcessed: 1,
              raw: 1000,
              processed: 1000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: chunk2Cars,
              yards: [yardB],
              observedVins: [
                // Same-yard obs for v1 vehicle -> skipped by upgraded vinYardIndex
                { vin: multiYardVin, locationCode: "chicago" },
                // Different-yard obs for v1 vehicle -> preserved by upgraded vinYardIndex!
                { vin: multiYardVin, locationCode: "rockford" },
              ],
              errors: [],
            });
          },
        },
      });

      expect(outcome).toMatchObject({
        status: "published",
        accepted: 2200,
        observed: 2200,
        yards: 2,
      });

      const sql = yield* SqlClient.SqlClient;

      const yardCounts = yield* sql<{ code: string; accepted: number; observed: number }>`
        SELECT code, accepted, observed
        FROM inventory.source_census_published_yard
        WHERE source = 'aero'
        ORDER BY code`;

      // rockford observed 1000 own vehicles + 1 multi-yard observation from v1's chicago vehicle!
      expect(yardCounts).toEqual([
        { code: "chicago", accepted: 1200, observed: 1200 },
        { code: "rockford", accepted: 1000, observed: 1001 },
      ]);

      // All v2 parts and manifest cleaned up (legacy .part-* shards also cleaned or expired by lifecycle).
      const remainingV2 = [...r2.objects.keys()].filter(
        (k) => k === `progress/v2/${day}/aero.json` || k.includes("/parts/"),
      );

      expect(remainingV2).toHaveLength(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("transient R2 readPart error mid-staging recovers on retry with backoff and publishes cleanly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "1".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTRTR0", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const sleepDelays: number[] = [];

      // Fail the first 2 reads of ordinal 1 during staging; 3rd attempt succeeds.
      r2.failNextGet((key) => /\/parts\/.*-1-[a-f0-9]+\.json$/u.test(key), 2);

      const outcome = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "read-retry-pass1",
        progressStore: createSourceProgressStore(r2.bucket, "byot"),
        sleep: (ms) =>
          Effect.sync(() => {
            sleepDelays.push(ms);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "byot",
              status: "complete",
              terminal: true,
              cursor: { storeIndex: 1 },
              pagesProcessed: 1,
              raw: 2000,
              processed: 2000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
        },
      });

      expect(outcome).toMatchObject({
        status: "published",
        accepted: 2000,
        observed: 2000,
        yards: 1,
      });
      expect(sleepDelays).toEqual([100, 250]);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persistent R2 readPart error holds with manifest and parts intact without provider failure and publishes once R2 recovers; missing/corrupt still clears and recrawls", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "2".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTRDER", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const store = createSourceProgressStore(r2.bucket, "byot");
      const providerStatuses: string[] = [];
      const sleepDelays: number[] = [];
      let crawls = 0;

      // Fail ALL reads of ordinal 1 persistently on pass 1 (0 = infinite).
      r2.failNextGet((key) => /\/parts\/.*-1-[a-f0-9]+\.json$/u.test(key), 0);

      const runner: ChunkRunner = {
        runChunk: () => {
          crawls += 1;

          return Effect.succeed({
            source: "byot",
            status: "complete",
            terminal: true,
            cursor: { storeIndex: 1 },
            pagesProcessed: 1,
            raw: 2000,
            processed: 2000,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles,
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "read-err-pass1",
        runner,
        progressStore: store,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            providerStatuses.push(state);
          }),
        sleep: (ms) =>
          Effect.sync(() => {
            sleepDelays.push(ms);
          }),
      });

      expect(pass1).toMatchObject({
        status: "held",
        error: formatStorageUnavailableCooldownError(1),
      });
      // Initial attempt + 3 retries = 3 sleep delays.
      expect(sleepDelays).toEqual([100, 250, 500]);
      // Not charged as a provider failure.
      expect(providerStatuses).toEqual([]);

      const [dayRow1] = yield* listSourceDays(day);
      expect(dayRow1?.failedAttempts).toBe(0);
      expect(dayRow1?.lastError).toBe(formatStorageUnavailableCooldownError(1));

      // Part 0 already staged in Postgres; manifest AND every R2 part remain completely intact!
      const savedManifestRead = yield* store.load(day, "byot");

      const savedManifest =
        savedManifestRead.status === "found" ? savedManifestRead.checkpoint : null;

      expect(savedManifest?.version).toBe(2);

      if (savedManifest?.version === 2) {
        expect(savedManifest.streamedParts).toHaveLength(2);

        for (const part of savedManifest.streamedParts) {
          expect(r2.objects.has(part.key)).toBe(true);
        }
      }

      // Recover R2 reads and advance past the short 60s storage deferral cooldown.
      r2.failNextGet(() => false, 1);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'byot' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "read-err-pass2",
        runner,
        progressStore: store,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            providerStatuses.push(state);
          }),
      });

      expect(pass2).toMatchObject({
        status: "published",
        accepted: 2000,
        observed: 2000,
        yards: 1,
      });
      // Zero re-crawl needed: resumed straight from the preserved manifest + parts!
      expect(crawls).toBe(1);
      expect(providerStatuses).toEqual(["published"]);
      expect(r2.objects.size).toBe(0);

      // Now verify missing and corrupt parts STILL clear manifest + all parts (no retry) and recrawl cleanly.
      for (const mode of ["missing", "corrupt"] as const) {
        const source = mode === "missing" ? ("weberbrothers" as const) : ("autorecycler" as const);
        const yardCode = mode === "missing" ? "wb-1" : "ar-1";
        const modeYard = makeYard(source, yardCode, `Yard ${source}`);

        yield* seedSourceCensusBaseline({
          source,
          runId: `prev-${source}`,
          publishedAt: Date.now() - 86_400_000,
          accepted: 2000,
          sha256: (mode === "missing" ? "3" : "4").repeat(64),
          yards: [{ code: yardCode, accepted: 2000 }],
        });

        const modeVehicles = Array.from({ length: 2000 }, (_, i) =>
          makeVehicle(
            source,
            yardCode,
            mode === "missing" ? "1WBMISS00" : "1ARCORR00",
            i + 1,
            arrivalIso,
          ),
        );

        const modeR2 = createMockR2();
        const modeStore = createSourceProgressStore(modeR2.bucket, source);
        const modeSleeps: number[] = [];

        const modeRunner: ChunkRunner = {
          runChunk: (req) =>
            Effect.succeed(
              req.cursor === undefined
                ? {
                    source,
                    status: "paused",
                    terminal: false,
                    cursor: { page: 1 },
                    pagesProcessed: 1,
                    raw: 1100,
                    processed: 1100,
                    rejected: 0,
                    duplicateVehicles: 0,
                    vehicles: modeVehicles.slice(0, 1100),
                    yards: [modeYard],
                    observedVins: [],
                    errors: [],
                    retryAfterMs: 1000,
                  }
                : {
                    source,
                    status: "complete",
                    terminal: true,
                    cursor: { page: 2 },
                    pagesProcessed: 1,
                    raw: 900,
                    processed: 900,
                    rejected: 0,
                    duplicateVehicles: 0,
                    vehicles: modeVehicles.slice(1100),
                    yards: [modeYard],
                    observedVins: [],
                    errors: [],
                  },
            ),
        };

        const mPass1 = yield* runSourceDailyIngestion({
          source,
          day,
          runId: `${mode}-1`,
          runner: modeRunner,
          progressStore: modeStore,
        });

        expect(mPass1.status).toBe("held");
        const mSavedRead = yield* modeStore.load(day, source);
        const mSaved = mSavedRead.status === "found" ? mSavedRead.checkpoint : null;
        expect(mSaved?.version).toBe(2);

        if (mSaved?.version === 2) {
          const part0Key = mSaved.streamedParts[0]?.key;

          if (!part0Key) throw new Error("Expected streamed part 0");

          if (mode === "missing") modeR2.objects.delete(part0Key);
          else modeR2.objects.set(part0Key, "{corrupt-json");
        }

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 120000,
              last_completed_at = last_completed_at - 120000
          WHERE source = ${source} AND day = ${day}::date`;

        const mPass2 = yield* runSourceDailyIngestion({
          source,
          day,
          runId: `${mode}-2`,
          runner: modeRunner,
          progressStore: modeStore,
          sleep: (ms) =>
            Effect.sync(() => {
              modeSleeps.push(ms);
            }),
        });

        expect(mPass2).toMatchObject({
          status: "held",
          error: expect.stringContaining(mode === "missing" ? "is missing" : "is corrupt"),
        });
        // Missing/corrupt does not waste retries and clears manifest + all parts for clean recrawl.
        expect(modeSleeps).toEqual([]);
        expect(modeR2.objects.size).toBe(0);

        const modeRow = (yield* listSourceDays(day)).find((r) => r.source === source);
        expect(modeRow?.failedAttempts).toBe(1);
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("transient R2 writePart PUT failure recovers on retry with backoff and publishes cleanly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "5".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTWRTR", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const sleepDelays: number[] = [];

      // Fail the first 2 PUTs of any R2 part; 3rd attempt succeeds.
      r2.failNextPut((key) => key.includes("/parts/"), 2);

      const outcome = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "write-retry-pass1",
        progressStore: createSourceProgressStore(r2.bucket, "byot"),
        sleep: (ms) =>
          Effect.sync(() => {
            sleepDelays.push(ms);
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "byot",
              status: "complete",
              terminal: true,
              cursor: { storeIndex: 1 },
              pagesProcessed: 1,
              raw: 2000,
              processed: 2000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
        },
      });

      expect(outcome).toMatchObject({
        status: "published",
        accepted: 2000,
        observed: 2000,
        yards: 1,
      });
      expect(sleepDelays).toEqual([100, 250]);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("persistent R2 writePart PUT failure holds with checkpoint intact without provider failure and stops cleanly at bounded deferral cap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("pyp", "1001", "LKQ Pick Your Part", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "pyp",
        runId: "prev-pyp",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2200,
        sha256: "6".repeat(64),
        yards: [{ code: "1001", accepted: 2200 }],
      });

      const vehicles = Array.from({ length: 2200 }, (_, i) =>
        makeVehicle("pyp", "1001", "1PYPWRCAP", i + 1, arrivalIso),
      );

      const r2 = createMockR2();

      const runner: ChunkRunner = {
        runChunk: (req) =>
          Effect.succeed(
            req.cursor === undefined
              ? {
                  source: "pyp",
                  status: "paused",
                  terminal: false,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 1100,
                  processed: 1100,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(0, 1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                  retryAfterMs: 1000,
                }
              : {
                  source: "pyp",
                  status: "complete",
                  terminal: true,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 1100,
                  processed: 1100,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                },
          ),
      };

      // Pass 1 saves a valid v2 checkpoint with part 0 + manifest.
      const pass1 = yield* runSourceDailyIngestion({
        source: "pyp",
        day,
        runId: "write-cap-init",
        runner,
        progressStore: r2.progressStore,
      });

      expect(pass1.status).toBe("held");
      const savedBeforeOutageRead = yield* r2.progressStore.load(day, "pyp");

      const savedBeforeOutage =
        savedBeforeOutageRead.status === "found" ? savedBeforeOutageRead.checkpoint : null;

      expect(savedBeforeOutage?.version).toBe(2);

      const part0Key =
        savedBeforeOutage?.version === 2 ? savedBeforeOutage.streamedParts[0]?.key : undefined;

      if (!part0Key) throw new Error("Expected saved part 0");

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'pyp' AND day = ${day}::date`;

      // Persistent R2 outage on every part PUT.
      r2.failNextPut((key) => key.includes("/parts/"), 0);

      const providerStatuses: string[] = [];
      const terminalFailures: TerminalSourceFailure[] = [];

      for (let deferral = 1; deferral <= MAX_STORAGE_UNAVAILABLE_DEFERRALS; deferral += 1) {
        const sleepDelays: number[] = [];

        const held = yield* runSourceDailyIngestion({
          source: "pyp",
          day,
          runId: `write-cap-defer-${deferral}`,
          runner,
          progressStore: r2.progressStore,
          onProviderStatus: (state) =>
            Effect.sync(() => {
              providerStatuses.push(state);
            }),
          onTerminalFailure: (failure) =>
            Effect.sync(() => {
              terminalFailures.push(failure);
            }),
          sleep: (ms) =>
            Effect.sync(() => {
              sleepDelays.push(ms);
            }),
        });

        expect(held).toMatchObject({
          status: "held",
          error: formatStorageUnavailableCooldownError(deferral),
        });
        expect(sleepDelays).toHaveLength(3);
        expect(providerStatuses).toEqual([]);
        expect(terminalFailures).toEqual([]);

        const [row] = yield* listSourceDays(day);
        expect(row?.failedAttempts).toBe(0);
        expect(row?.lastError).toBe(formatStorageUnavailableCooldownError(deferral));

        // Saved manifest and previously written part 0 stay completely intact!
        expect(r2.objects.has(part0Key)).toBe(true);
        expect(yield* r2.progressStore.load(day, "pyp")).toEqual(savedBeforeOutageRead);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
              last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
          WHERE source = 'pyp' AND day = ${day}::date`;
      }

      // Next attempt hits the 60s deferral window -> records the real R2 error,
      // keeps checkpoint intact, does NOT charge failed_attempts or fire external alert,
      // and retries within minutes (INTERNAL_RETRY_DELAY_MS).
      const capHit = yield* runSourceDailyIngestion({
        source: "pyp",
        day,
        runId: "write-cap-exceeded",
        runner,
        progressStore: r2.progressStore,
        onProviderStatus: (state) =>
          Effect.sync(() => {
            providerStatuses.push(state);
          }),
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
        sleep: () => Effect.void,
      });

      expect(capHit).toMatchObject({
        status: "held",
        error: expect.stringContaining("Simulated R2 put failure"),
      });
      expect(providerStatuses).toEqual([]);
      expect(terminalFailures).toEqual([]);

      const [rowAfterCap] = yield* listSourceDays(day);
      expect(rowAfterCap?.failedAttempts).toBe(0);
      expect(rowAfterCap?.lastError).toContain("Simulated R2 put failure");

      // Not immediately due at 60s, becomes due after INTERNAL_RETRY_DELAY_MS (2m).
      expect(
        dueSources({
          days: yield* listSourceDays(day),
          enabledSources: ["pyp"],
          pausedSources: new Set(),
          nowMs: (rowAfterCap?.lastCompletedAt ?? Date.now()) + STORAGE_UNAVAILABLE_COOLDOWN_MS,
        }),
      ).toEqual([]);
      expect(
        dueSources({
          days: yield* listSourceDays(day),
          enabledSources: ["pyp"],
          pausedSources: new Set(),
          nowMs: (rowAfterCap?.lastCompletedAt ?? Date.now()) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual(["pyp"]);

      // Manifest & part 0 stay intact even with 2 prior external failures, and our R2 error
      // still does NOT increment failed_attempts or trigger the 3rd-external-failure alert.
      expect(r2.objects.has(part0Key)).toBe(true);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET failed_attempts = 2,
            last_error = ${formatStorageUnavailableCooldownError(MAX_STORAGE_UNAVAILABLE_DEFERRALS)},
            last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'pyp' AND day = ${day}::date`;

      const stillInternal = yield* runSourceDailyIngestion({
        source: "pyp",
        day,
        runId: "write-cap-still-internal",
        runner,
        progressStore: r2.progressStore,
        onTerminalFailure: (failure) =>
          Effect.sync(() => {
            terminalFailures.push(failure);
          }),
        sleep: () => Effect.void,
      });

      expect(stillInternal.status).toBe("held");
      expect(terminalFailures).toHaveLength(0);
      const [rowAfterSecond] = yield* listSourceDays(day);
      expect(rowAfterSecond?.failedAttempts).toBe(2);
      expect(
        dueSources({
          days: rowAfterSecond ? [rowAfterSecond] : [],
          enabledSources: ["pyp"],
          pausedSources: new Set(),
          nowMs: (rowAfterSecond?.lastCompletedAt ?? Date.now()) + INTERNAL_RETRY_DELAY_MS,
        }),
      ).toEqual(["pyp"]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("failed manifest progressStore.save after chunk.restart leaves all old R2 parts intact", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "7".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const oldVehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTOLD0", i + 1, arrivalIso),
      );

      const restartedVehicles = Array.from({ length: 1200 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTRST0", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const store = createSourceProgressStore(r2.bucket, "byot");
      let passNumber = 0;

      const runner: ChunkRunner = {
        runChunk: (req) => {
          passNumber += 1;

          if (passNumber === 1) {
            return Effect.succeed({
              source: "byot",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 1100,
              processed: 1100,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: oldVehicles.slice(0, 1100),
              yards: [yard],
              observedVins: [],
              errors: [],
              retryAfterMs: 1000,
            });
          }

          if (passNumber === 2) {
            expect(req.cursor).toEqual({ page: 1 });

            return Effect.succeed({
              source: "byot",
              status: "paused",
              terminal: false,
              restart: true,
              cursor: { page: 1, generation: 2 },
              pagesProcessed: 1,
              raw: 1200,
              processed: 1200,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: restartedVehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
              retryAfterMs: 1000,
            });
          }

          // Pass 3 resumes from the still-live Pass 1 manifest!
          expect(req.cursor).toEqual({ page: 1 });

          return Effect.succeed({
            source: "byot",
            status: "complete",
            terminal: true,
            cursor: { page: 2 },
            pagesProcessed: 1,
            raw: 900,
            processed: 900,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: oldVehicles.slice(1100),
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      // Pass 1 writes old part 0 + manifest v2.
      const pass1 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "restart-save-1",
        runner,
        progressStore: store,
      });

      expect(pass1.status).toBe("held");
      const pass1ManifestRead = yield* store.load(day, "byot");

      const pass1Manifest =
        pass1ManifestRead.status === "found" ? pass1ManifestRead.checkpoint : null;

      expect(pass1Manifest?.version).toBe(2);

      const oldPartKey =
        pass1Manifest?.version === 2 ? pass1Manifest.streamedParts[0]?.key : undefined;

      if (!oldPartKey) throw new Error("Expected pass 1 streamed part");

      expect(r2.objects.has(oldPartKey)).toBe(true);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'byot' AND day = ${day}::date`;

      // Pass 2: chunk.restart succeeds writing new part, then manifest save FAILS!
      r2.failNextPut((key) => key === `progress/v2/${day}/byot.json`, 1);

      const pass2 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "restart-save-2",
        runner,
        progressStore: store,
      });

      expect(pass2.status).toBe("held");

      // CRITICAL: because manifest save returned false, oldPartKey MUST NOT have been pruned,
      // and the live manifest in R2 still points to oldPartKey!
      expect(r2.objects.has(oldPartKey)).toBe(true);
      expect(yield* store.load(day, "byot")).toEqual(pass1ManifestRead);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'byot' AND day = ${day}::date`;

      // Pass 3 resumes cleanly from the intact Pass 1 manifest + oldPartKey and publishes!
      const pass3 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "restart-save-3",
        runner,
        progressStore: store,
      });

      expect(pass3).toMatchObject({
        status: "published",
        accepted: 2000,
        observed: 2000,
        yards: 1,
      });
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("small source (not in LARGE_SOURCES) stays on the untouched v1 inline checkpoint path with zero R2 part writes or reads", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("aero", "chicago", "Aero Auto Parts");

      yield* seedSourceCensusBaseline({
        source: "aero",
        runId: "prev-aero",
        publishedAt: Date.now() - 86_400_000,
        accepted: 1500,
        sha256: "8".repeat(64),
        yards: [{ code: "chicago", accepted: 1500 }],
      });

      const vehicles = Array.from({ length: 1500 }, (_, i) =>
        makeVehicle("aero", "chicago", "1AEROV1IN", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const smallStore = createSourceProgressStore(r2.bucket, "aero");
      const largeStore = createSourceProgressStore(r2.bucket, "pyp");

      expect(smallStore.writePart).toBeUndefined();
      expect(smallStore.readPart).toBeUndefined();
      expect(smallStore.deleteParts).toBeUndefined();
      expect(largeStore.writePart).toBeDefined();
      expect(largeStore.readPart).toBeDefined();

      const runner: ChunkRunner = {
        runChunk: (req) =>
          Effect.succeed(
            req.cursor === undefined
              ? {
                  source: "aero",
                  status: "paused",
                  terminal: false,
                  cursor: { page: 1 },
                  pagesProcessed: 1,
                  raw: 1100,
                  processed: 1100,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(0, 1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                  retryAfterMs: 1000,
                }
              : {
                  source: "aero",
                  status: "complete",
                  terminal: true,
                  cursor: { page: 2 },
                  pagesProcessed: 1,
                  raw: 400,
                  processed: 400,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(1100),
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                },
          ),
      };

      const pass1 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "small-v1-1",
        runner,
        progressStore: smallStore,
      });

      expect(pass1.status).toBe("held");
      expect(r2.stats.partPuts).toBe(0);
      expect(r2.stats.partGets).toBe(0);

      const savedRead = yield* smallStore.load(day, "aero");
      const saved = savedRead.status === "found" ? savedRead.checkpoint : null;
      expect(saved?.version).toBe(1);

      if (saved?.version === 1) {
        expect(saved.vehicles).toHaveLength(1100);
      }

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'aero' AND day = ${day}::date`;

      const pass2 = yield* runSourceDailyIngestion({
        source: "aero",
        day,
        runId: "small-v1-2",
        runner,
        progressStore: smallStore,
      });

      expect(pass2).toMatchObject({
        status: "published",
        accepted: 1500,
        observed: 1500,
        yards: 1,
      });
      expect(r2.stats.partPuts).toBe(0);
      expect(r2.stats.partGets).toBe(0);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("progressStore.load read_error retries with backoff, holds with preserveCheckpoint on persistent failure, and resumes cleanly without restarting from zero", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "9".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTLDER", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const store = createSourceProgressStore(r2.bucket, "byot");
      const seenCursors: unknown[] = [];

      const runner: ChunkRunner = {
        runChunk: (req) => {
          seenCursors.push(req.cursor);

          if (req.cursor === undefined) {
            return Effect.succeed({
              source: "byot",
              status: "paused",
              terminal: false,
              cursor: { page: 1 },
              pagesProcessed: 1,
              raw: 1100,
              processed: 1100,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: vehicles.slice(0, 1100),
              yards: [yard],
              observedVins: [],
              errors: [],
              retryAfterMs: 1000,
            });
          }

          return Effect.succeed({
            source: "byot",
            status: "complete",
            terminal: true,
            cursor: { page: 2 },
            pagesProcessed: 1,
            raw: 900,
            processed: 900,
            rejected: 0,
            duplicateVehicles: 0,
            vehicles: vehicles.slice(1100),
            yards: [yard],
            observedVins: [],
            errors: [],
          });
        },
      };

      // Pass 1 writes streamed part 0 + v2 manifest checkpoint.
      const pass1 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "load-err-1",
        runner,
        progressStore: store,
      });

      expect(pass1.status).toBe("held");
      expect(seenCursors).toEqual([undefined]);

      const manifestKey = `progress/v2/${day}/byot.json`;
      const savedBeforeOutage = yield* store.load(day, "byot");
      expect(savedBeforeOutage.status).toBe("found");

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'byot' AND day = ${day}::date`;

      // Persistent R2 manifest GET outage across initial try + all 3 retries (4 calls).
      r2.failNextGet((key) => key === manifestKey, 4);
      const persistentSleeps: number[] = [];
      const providerStatuses: string[] = [];

      const pass2 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "load-err-2",
        runner,
        progressStore: store,
        partIoBackoffMs: [10, 20, 30],
        sleep: (ms) =>
          Effect.sync(() => {
            persistentSleeps.push(ms);
          }),
        onProviderStatus: (state) =>
          Effect.sync(() => {
            providerStatuses.push(state);
          }),
      });

      // Must NOT restart from zero (0 runner calls), must preserve checkpoint and parts,
      // and must defer cleanly via bounded storage-unavailable cooldown.
      expect(pass2).toEqual({
        source: "byot",
        day,
        runId: "load-err-2",
        status: "held",
        error: formatStorageUnavailableCooldownError(1),
      });
      expect(persistentSleeps).toEqual([10, 20, 30]);
      expect(seenCursors).toEqual([undefined]);
      expect(providerStatuses).toEqual([]);
      expect(yield* store.load(day, "byot")).toEqual(savedBeforeOutage);

      const [rowAfterDefer] = yield* listSourceDays(day);
      expect(rowAfterDefer?.failedAttempts).toBe(0);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'byot' AND day = ${day}::date`;

      // Pass 3: 2 transient manifest GET errors followed by recovery on retry #2!
      r2.failNextGet((key) => key === manifestKey, 2);
      const transientSleeps: number[] = [];

      const pass3 = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "load-err-3",
        runner,
        progressStore: store,
        partIoBackoffMs: [10, 20, 30],
        sleep: (ms) =>
          Effect.sync(() => {
            transientSleeps.push(ms);
          }),
      });

      expect(pass3).toMatchObject({
        status: "published",
        accepted: 2000,
        observed: 2000,
        yards: 1,
      });
      expect(transientSleeps).toEqual([10, 20]);
      expect(seenCursors).toEqual([undefined, { page: 1 }]);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("progressStore.load corrupt and missing checkpoints start fresh cleanly without wasting retries", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "a".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTCRPT", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const store = createSourceProgressStore(r2.bucket, "byot");
      r2.objects.set(`progress/v2/${day}/byot.json`, "{corrupt-json");

      const sleepDelays: number[] = [];
      const cursors: unknown[] = [];

      const outcome = yield* runSourceDailyIngestion({
        source: "byot",
        day,
        runId: "corrupt-fresh-1",
        runner: {
          runChunk: (req) => {
            cursors.push(req.cursor);

            return Effect.succeed({
              source: "byot",
              status: "complete",
              terminal: true,
              cursor: { done: true },
              pagesProcessed: 1,
              raw: 2000,
              processed: 2000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles,
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: store,
        partIoBackoffMs: [10, 20, 30],
        sleep: (ms) =>
          Effect.sync(() => {
            sleepDelays.push(ms);
          }),
      });

      expect(outcome).toMatchObject({ status: "published", accepted: 2000, yards: 1 });
      expect(cursors).toEqual([undefined]);
      expect(sleepDelays).toEqual([]);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("concurrent k=2 large sources stream to R2 in parallel while withPublishLock serializes publishSourceCensus commits one at a time", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const day = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = new Date(Date.now() - 86_400_000).toISOString();

      const byotYard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");
      const wbYard = makeYard("weberbrothers", "wb-1", "Weber Brothers", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "b".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      yield* seedSourceCensusBaseline({
        source: "weberbrothers",
        runId: "prev-weberbrothers",
        publishedAt: Date.now() - 86_400_000,
        accepted: 2000,
        sha256: "c".repeat(64),
        yards: [{ code: "wb-1", accepted: 2000 }],
      });

      const byotVehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTPARL", i + 1, arrivalIso),
      );

      const wbVehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("weberbrothers", "wb-1", "1WBPARL00", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const publishSemaphore = Semaphore.makeUnsafe(1);

      let activeCrawls = 0;
      let maxConcurrentCrawls = 0;
      let activePublishes = 0;
      let maxConcurrentPublishes = 0;
      let publishEvents = 0;
      let secondWaitedForFirst = false;

      const publishIntervals: { readonly startMs: number; readonly endMs: number }[] = [];

      const withTrackedPublishLock = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, R> =>
        Effect.suspend(() => {
          if (activePublishes > 0) secondWaitedForFirst = true;

          return publishSemaphore.withPermit(
            Effect.acquireUseRelease(
              Effect.sync(() => {
                activePublishes += 1;
                publishEvents += 1;

                if (activePublishes > maxConcurrentPublishes)
                  maxConcurrentPublishes = activePublishes;

                return Date.now();
              }),
              () => Effect.sleep("80 millis").pipe(Effect.andThen(effect)),
              (startMs) =>
                Effect.sync(() => {
                  activePublishes -= 1;
                  publishIntervals.push({ startMs, endMs: Date.now() });
                }),
            ),
          );
        });

      const makeConcurrentRunner = (
        source: "byot" | "weberbrothers",
        yard: CensusYard,
        vehicles: readonly CensusVehicle[],
      ): ChunkRunner => ({
        runChunk: () =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              activeCrawls += 1;

              if (activeCrawls > maxConcurrentCrawls) maxConcurrentCrawls = activeCrawls;
            }),
            () =>
              Effect.sleep("25 millis").pipe(
                Effect.as({
                  source,
                  status: "complete" as const,
                  terminal: true,
                  cursor: { done: true },
                  pagesProcessed: 1,
                  raw: vehicles.length,
                  processed: vehicles.length,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: [...vehicles],
                  yards: [yard],
                  observedVins: [],
                  errors: [],
                }),
              ),
            () =>
              Effect.sync(() => {
                activeCrawls -= 1;
              }),
          ),
      });

      const [byotOutcome, wbOutcome] = yield* Effect.all(
        [
          runSourceDailyIngestion({
            source: "byot",
            day,
            runId: `cf-byot-${day}-1000-pool-large-1`,
            runner: makeConcurrentRunner("byot", byotYard, byotVehicles),
            progressStore: createSourceProgressStore(r2.bucket, "byot"),
            withPublishLock: withTrackedPublishLock,
          }),
          runSourceDailyIngestion({
            source: "weberbrothers",
            day,
            runId: `cf-weberbrothers-${day}-1000-pool-large-2`,
            runner: makeConcurrentRunner("weberbrothers", wbYard, wbVehicles),
            progressStore: createSourceProgressStore(r2.bucket, "weberbrothers"),
            withPublishLock: withTrackedPublishLock,
          }),
        ],
        { concurrency: 2 },
      );

      expect(byotOutcome).toMatchObject({ status: "published", accepted: 2000, yards: 1 });
      expect(wbOutcome).toMatchObject({ status: "published", accepted: 2000, yards: 1 });
      // Crawls overlapped concurrently (k = 2), while publishSourceCensus commits strictly serialized (1 at a time):
      // the second source explicitly waited for the first to finish and then committed cleanly!
      expect(maxConcurrentCrawls).toBe(2);
      expect(publishEvents).toBe(2);
      expect(maxConcurrentPublishes).toBe(1);
      expect(secondWaitedForFirst).toBe(true);
      expect(publishIntervals).toHaveLength(2);
      expect(publishIntervals[1]?.startMs ?? 0).toBeGreaterThanOrEqual(
        publishIntervals[0]?.endMs ?? Infinity,
      );
      expect(r2.stats.partPuts).toBe(4);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("progressStore.load read_error during cross-midnight adoptEarlierProgress holds cleanly without restarting from zero", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;
      const sql = yield* SqlClient.SqlClient;
      const nowMs = Date.now();
      const today = IngestionDay.make(new Date(nowMs).toISOString().slice(0, 10));
      const yesterday = IngestionDay.make(new Date(nowMs - 86_400_000).toISOString().slice(0, 10));
      const arrivalIso = new Date(nowMs - 86_400_000).toISOString();
      const yard = makeYard("byot", "byot-1", "BYOT Auto Parts", "Austin", "TX");

      yield* seedSourceCensusBaseline({
        source: "byot",
        runId: "prev-byot",
        publishedAt: nowMs - 2 * 86_400_000,
        accepted: 2000,
        sha256: "d".repeat(64),
        yards: [{ code: "byot-1", accepted: 2000 }],
      });

      const vehicles = Array.from({ length: 2000 }, (_, i) =>
        makeVehicle("byot", "byot-1", "1BYOTADPT", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const store = createSourceProgressStore(r2.bucket, "byot");

      // Store a valid yesterday v2 checkpoint in R2.
      const part0 = vehicles.slice(0, 1000);
      const part0Key = `progress/v2/${yesterday}/byot/parts/cf-byot-${yesterday}-1-0-${"e".repeat(16)}.json`;

      const part0Sha = censusPartDigest({
        ordinal: 0,
        yards: [],
        vehicles: part0,
        observed: part0.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        raw: 1000,
        processed: 1000,
        rejected: 0,
      });

      yield* storeStreamedVehiclePart(r2.bucket, part0Key, part0);
      yield* storeProgressCheckpoint(r2.bucket, {
        version: 2,
        source: "byot",
        day: yesterday,
        crawlStartedAt: nowMs - 2 * 3_600_000,
        cursor: { page: 5 },
        pagesProcessed: 5,
        raw: 1000,
        processed: 1000,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [yard],
        vehicles: [],
        observed: [],
        streamedParts: [{ key: part0Key, ordinal: 0, vehicleCount: 1000, sha256: part0Sha }],
        vinYards: [{ locationCode: "byot-1", vins: part0.map((v) => v.vin) }],
      });

      // Simulate persistent R2 GET error on yesterday's manifest during adoption.
      const yesterdayKey = `progress/v2/${yesterday}/byot.json`;
      r2.failNextGet((key) => key === yesterdayKey, 4);
      const seenCursors: unknown[] = [];

      const held = yield* runSourceDailyIngestion({
        source: "byot",
        day: today,
        runId: "adopt-read-err-1",
        resumeDays: 1,
        runner: {
          runChunk: (req) => {
            seenCursors.push(req.cursor);

            return Effect.succeed({
              source: "byot",
              status: "complete",
              terminal: true,
              cursor: { page: 6 },
              pagesProcessed: 1,
              raw: 1000,
              processed: 1000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: vehicles.slice(1000),
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: store,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(held).toEqual({
        source: "byot",
        day: today,
        runId: "adopt-read-err-1",
        status: "held",
        error: formatStorageUnavailableCooldownError(1),
      });
      // Runner never started from zero; yesterday's manifest and part remain intact.
      expect(seenCursors).toEqual([]);
      expect(r2.objects.has(yesterdayKey)).toBe(true);
      expect(r2.objects.has(part0Key)).toBe(true);

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'byot' AND day = ${today}::date`;

      // Next pass adopts yesterday's checkpoint cleanly and finishes from cursor { page: 5 }.
      const resumed = yield* runSourceDailyIngestion({
        source: "byot",
        day: today,
        runId: "adopt-read-err-2",
        resumeDays: 1,
        runner: {
          runChunk: (req) => {
            seenCursors.push(req.cursor);

            return Effect.succeed({
              source: "byot",
              status: "complete",
              terminal: true,
              cursor: { page: 6 },
              pagesProcessed: 1,
              raw: 1000,
              processed: 1000,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: vehicles.slice(1000),
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: store,
      });

      expect(resumed).toMatchObject({ status: "published", accepted: 2000, yards: 1 });
      expect(seenCursors).toEqual([{ page: 5 }]);
      expect(r2.objects.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("checkpoint-state/v1/ pruning stays <= 2 objects at all times, gates deletion on manifest save, leaves 0 for autorecycler, and keeps only terminal state when onTerminalCursor is set", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const autoYard = makeYard("autorecycler", "AR-1", "AutoRecycler Yard", "Indianapolis", "IN");

      yield* seedSourceCensusBaseline({
        source: "autorecycler",
        runId: "prev-auto",
        publishedAt: Date.now() - 86_400_000,
        accepted: 120,
        sha256: "a".repeat(64),
        yards: [{ code: "AR-1", accepted: 120 }],
      });

      const r2 = createMockR2();

      const autoVehicles = Array.from({ length: 120 }, (_, i) =>
        makeVehicle("autorecycler", "AR-1", "1ARPRUNE0", i + 1, arrivalIso),
      );

      let maxCheckpointStates = 0;

      const recordPeak = () => {
        const count = [...r2.objects.keys()].filter((k) =>
          k.startsWith("checkpoint-state/v1/"),
        ).length;

        if (count > maxCheckpointStates) maxCheckpointStates = count;
      };

      const checkpointStateStore = {
        load: (path: string) => readCheckpointState(r2.bucket, path),
        save: (path: string, packed: string) =>
          storeCheckpointState(r2.bucket, path, packed).pipe(
            Effect.tap(() => Effect.sync(recordPeak)),
          ),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(
            Effect.tap(() => Effect.sync(recordPeak)),
            Effect.ignore,
          ),
      };

      const state1 = "checkpoint-state/v1/autorecycler/run-1/00000000-0001.json.gz";
      const state2 = "checkpoint-state/v1/autorecycler/run-1/00000000-0002.json.gz";
      const state3 = "checkpoint-state/v1/autorecycler/run-1/00000000-0003.json.gz";
      const state4 = "checkpoint-state/v1/autorecycler/run-1/00000000-0004.json.gz";

      let chunkIdx = 0;

      // Pass 1: 2 chunks then pause on cooldown -> saves manifest referencing state2.
      const pass1 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: today,
        runId: "run-1",
        runner: {
          runChunk: () => {
            chunkIdx += 1;

            if (chunkIdx === 1) {
              return Effect.succeed({
                source: "autorecycler",
                status: "paused",
                terminal: false,
                cursor: { source: "autorecycler", phase: "ario-read", statePath: state1 },
                checkpointStatePath: state1,
                checkpointState: "gzip:state-1",
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            }

            return Effect.succeed({
              source: "autorecycler",
              status: "paused",
              terminal: false,
              cursor: { source: "autorecycler", phase: "ario-read", statePath: state2 },
              checkpointStatePath: state2,
              checkpointState: "gzip:state-2",
              retryAfterMs: 60_000,
              pagesProcessed: 1,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore,
      });

      expect(pass1.status).toBe("held");
      // state1 was pruned immediately on chunk 2; only state2 remains with the manifest.
      expect(r2.objects.has(state1)).toBe(false);
      expect(r2.objects.has(state2)).toBe(true);
      expect(maxCheckpointStates).toBeLessThanOrEqual(2);

      // Pass 2: chunk 3 writes state3, then manifest save FAILS -> state2 MUST stay intact!
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'autorecycler' AND day = ${today}::date`;

      r2.failNextPut((key) => key === `progress/v2/${today}/autorecycler.json`, 1);

      const pass2FailedManifest = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: today,
        runId: "run-2",
        runner: {
          runChunk: (req) => {
            expect(req.checkpointStatePath).toBe(state2);
            expect(req.checkpointState).toBe("gzip:state-2");

            return Effect.succeed({
              source: "autorecycler",
              status: "paused",
              terminal: false,
              cursor: { source: "autorecycler", phase: "ario-read", statePath: state3 },
              checkpointStatePath: state3,
              checkpointState: "gzip:state-3",
              retryAfterMs: 60_000,
              pagesProcessed: 1,
              raw: 0,
              processed: 0,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore,
      });

      expect(pass2FailedManifest.status).toBe("held");
      // Manifest save failed so state2 (still referenced by on-disk manifest) was NOT deleted!
      expect(r2.objects.has(state2)).toBe(true);
      expect(maxCheckpointStates).toBeLessThanOrEqual(2);

      // Pass 3: resumes from state2, advances to state4 (ario phase without new state on final yard),
      // and publishes cleanly -> 0 checkpoint-state/v1/ objects left!
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'autorecycler' AND day = ${today}::date`;

      let pass3Chunk = 0;

      const pass3 = yield* runSourceDailyIngestion({
        source: "autorecycler",
        day: today,
        runId: "run-3",
        runner: {
          runChunk: (req) => {
            pass3Chunk += 1;

            if (pass3Chunk === 1) {
              expect(req.checkpointStatePath).toBe(state2);

              return Effect.succeed({
                source: "autorecycler",
                status: "paused",
                terminal: false,
                cursor: { source: "autorecycler", phase: "ario", yardIndex: 0, statePath: state4 },
                checkpointStatePath: state4,
                checkpointState: "gzip:state-4",
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            }

            // Ario replay chunk keeps state4 loaded without returning a new checkpointState.
            expect(req.checkpointStatePath).toBe(state4);
            expect(req.checkpointState).toBe("gzip:state-4");

            return Effect.succeed({
              source: "autorecycler",
              status: "complete",
              terminal: true,
              cursor: { source: "autorecycler", phase: "complete" },
              pagesProcessed: 1,
              raw: autoVehicles.length,
              processed: autoVehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: autoVehicles,
              yards: [autoYard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore,
      });

      expect(pass3).toMatchObject({ status: "published", accepted: 120, yards: 1 });
      // Both manifest-referenced states (state2 and state4) are pruned on publish;
      // state3 (unreferenced orphan from the failed manifest write) is intentionally
      // NOT deleted on manifest-save failure and stays under the 7-day expiring prefix.
      expect(r2.objects.has(state2)).toBe(false);
      expect(r2.objects.has(state4)).toBe(false);
      expect(r2.objects.has(state3)).toBe(true);

      // Now verify an incremental-cursor source (with onTerminalCursor) keeps ONLY its new terminal
      // statePath and deletes superseded intra-run objects plus prior day's state after publish.
      const incYard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 70,
        sha256: "b".repeat(64),
        yards: [{ code: "CM-1", accepted: 70 }],
      });

      const urgR2 = createMockR2();
      const prevUrgState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0000.json.gz";
      const midUrgState = "checkpoint-state/v1/citymotors/cm-1/00000000-0001.json.gz";
      const finalUrgState = "terminal-checkpoint-state/v1/citymotors/cm-1/00000000-0002.json.gz";
      urgR2.objects.set(prevUrgState, "gzip:prev-cm");

      const urgStateStore = {
        load: (path: string) => readCheckpointState(urgR2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(urgR2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(urgR2.bucket, paths).pipe(Effect.ignore),
      };

      const savedTerminalCursors: TerminalCursorRecord[] = [];
      let urgChunk = 0;

      const urgVehicles = Array.from({ length: 70 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMTERM00", i + 1, arrivalIso),
      );

      const urgOutcome = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-1",
        loadPreviousCursor: () =>
          Effect.succeed({ source: "citymotors", phase: "complete", statePath: prevUrgState }),
        onTerminalCursor: (record) =>
          Effect.sync(() => {
            savedTerminalCursors.push(record);
          }),
        runner: {
          runChunk: (req) => {
            urgChunk += 1;

            if (urgChunk === 1) {
              expect(req.checkpointStatePath).toBe(prevUrgState);
              expect(req.checkpointState).toBe("gzip:prev-cm");

              return Effect.succeed({
                source: "citymotors",
                status: "paused",
                terminal: false,
                cursor: { source: "citymotors", phase: "opening", statePath: midUrgState },
                checkpointStatePath: midUrgState,
                checkpointState: "gzip:mid-cm",
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            }

            return Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: { source: "citymotors", phase: "complete", statePath: finalUrgState },
              checkpointStatePath: finalUrgState,
              checkpointState: "gzip:final-cm",
              pagesProcessed: 1,
              raw: urgVehicles.length,
              processed: urgVehicles.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: urgVehicles,
              yards: [incYard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: urgR2.progressStore,
        checkpointStateStore: urgStateStore,
      });

      expect(urgOutcome).toMatchObject({ status: "published", accepted: 70, yards: 1 });
      expect(savedTerminalCursors).toHaveLength(1);
      // Only finalUrgState survives; midUrgState and prevUrgState were pruned cleanly.
      expect([...urgR2.objects.keys()]).toEqual([finalUrgState]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("checkpointStateStore.load retries transient R2 errors and holds as storage unavailable on persistent R2 errors instead of cold-starting", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 70,
        sha256: "c".repeat(64),
        yards: [{ code: "CM-1", accepted: 70 }],
      });

      const r2 = createMockR2();
      const prevState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0001.json.gz";
      r2.objects.set(prevState, "gzip:prev-state");

      let loadCalls = 0;

      const checkpointStateStore = {
        load: (path: string) => {
          loadCalls += 1;

          return readCheckpointState(r2.bucket, path);
        },
        save: (path: string, packed: string) => storeCheckpointState(r2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(Effect.ignore),
      };

      // Persistent R2 GET failure (4 attempts = 1 initial + 3 retries) MUST hold as
      // storage unavailable and NEVER invoke runner.runChunk without state!
      r2.failNextGet((key) => key === prevState, 4);
      let chunkCalls = 0;

      const held = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-load-err-1",
        loadPreviousCursor: () =>
          Effect.succeed({ source: "citymotors", phase: "complete", statePath: prevState }),
        runner: {
          runChunk: () => {
            chunkCalls += 1;

            return Effect.die(new Error("runner.runChunk must not run when R2 state read failed"));
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(held).toEqual({
        source: "citymotors",
        day: today,
        runId: "cm-load-err-1",
        status: "held",
        error: formatStorageUnavailableCooldownError(1),
      });
      expect(chunkCalls).toBe(0);
      expect(loadCalls).toBe(4);
      expect(r2.objects.has(prevState)).toBe(true);

      // Transient failure (2 failures then success on 3rd attempt) retries and succeeds!
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'citymotors' AND day = ${today}::date`;

      r2.failNextGet((key) => key === prevState, 2);
      loadCalls = 0;

      const cars = Array.from({ length: 70 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMRETRY0", i + 1, arrivalIso),
      );

      const ok = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-load-err-2",
        loadPreviousCursor: () =>
          Effect.succeed({ source: "citymotors", phase: "complete", statePath: prevState }),
        runner: {
          runChunk: (req) => {
            expect(req.checkpointStatePath).toBe(prevState);
            expect(req.checkpointState).toBe("gzip:prev-state");

            return Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: { source: "citymotors", phase: "complete", statePath: prevState },
              checkpointStatePath: prevState,
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(ok).toMatchObject({ status: "published", accepted: 70, yards: 1 });
      expect(loadCalls).toBe(3);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("deletes superseded terminal checkpoint state strictly AFTER new terminal cursor is persisted, and preserves old terminal state if cursor save fails (inline and deferred publish)", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 70,
        sha256: "d".repeat(64),
        yards: [{ code: "CM-1", accepted: 70 }],
      });

      const cars = Array.from({ length: 70 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMORDER0", i + 1, arrivalIso),
      );

      // 1. Inline publish with FAILED cursor save -> old terminal state MUST stay intact!
      const failR2 = createMockR2();
      const oldState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0001.json.gz";
      const newState = "terminal-checkpoint-state/v1/citymotors/cm-fail/00000000-0002.json.gz";
      failR2.objects.set(oldState, "gzip:old-state");

      const failStore = {
        load: (path: string) => readCheckpointState(failR2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(failR2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(failR2.bucket, paths).pipe(Effect.ignore),
      };

      const failOutcome = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-fail",
        loadPreviousCursor: () =>
          Effect.succeed({ source: "citymotors", phase: "complete", statePath: oldState }),
        onTerminalCursor: () => Effect.fail(new Error("Simulated R2 terminal cursor PUT failure")),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: { source: "citymotors", phase: "complete", statePath: newState },
              checkpointStatePath: newState,
              checkpointState: "gzip:new-state",
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
        },
        progressStore: failR2.progressStore,
        checkpointStateStore: failStore,
      });

      expect(failOutcome).toMatchObject({ status: "published", accepted: 70, yards: 1 });
      // Old terminal state MUST NOT be deleted because new terminal cursor failed to save!
      expect(failR2.objects.has(oldState)).toBe(true);

      // 2. Deferred publish (deadlineMs forces staged pendingPublish) ->
      //    verify strict ordering: saveTerminalCursor completes BEFORE oldState is deleted!
      const sixYard = makeYard("six03", "S603-1", "Six03 Yard", "Manchester", "NH");

      yield* seedSourceCensusBaseline({
        source: "six03",
        runId: "prev-six03",
        publishedAt: Date.now() - 86_400_000,
        accepted: 330,
        sha256: "e".repeat(64),
        yards: [{ code: "S603-1", accepted: 330 }],
      });

      const sixCars = Array.from({ length: 330 }, (_, i) =>
        makeVehicle("six03", "S603-1", "1SIX03ORD", i + 1, arrivalIso),
      );

      const defR2 = createMockR2();
      const defOld = "terminal-checkpoint-state/v1/six03/prev-def/00000000-0001.json.gz";
      const defNew = "terminal-checkpoint-state/v1/six03/def-1/00000000-0003.json.gz";
      defR2.objects.set(defOld, "gzip:def-old");

      const events: string[] = [];

      const defStore = {
        load: (path: string) => readCheckpointState(defR2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(defR2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          Effect.sync(() => {
            for (const p of paths) events.push(`delete:${p}`);
          }).pipe(Effect.andThen(deleteBucketKeys(defR2.bucket, paths).pipe(Effect.ignore))),
      };

      // Pass 1: crawls + stages + defers publish because deadlineMs is already elapsed.
      const pass1 = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "def-1",
        deadlineMs: Date.now() - 1000,
        loadPreviousCursor: () =>
          Effect.succeed({ source: "six03", phase: "complete", statePath: defOld }),
        onTerminalCursor: () =>
          Effect.sync(() => {
            events.push("saveTerminalCursor:unexpected-pass1");

            return true;
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "six03",
              status: "complete",
              terminal: true,
              cursor: { source: "six03", phase: "complete", statePath: defNew },
              checkpointStatePath: defNew,
              checkpointState: "gzip:def-new",
              pagesProcessed: 1,
              raw: sixCars.length,
              processed: sixCars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: sixCars,
              yards: [sixYard],
              observedVins: [],
              errors: [],
            }),
        },
        progressStore: defR2.progressStore,
        checkpointStateStore: defStore,
      });

      expect(pass1.status).toBe("held");
      // Neither defOld nor defNew was deleted before deferred publish commits.
      expect(defR2.objects.has(defOld)).toBe(true);
      expect(defR2.objects.has(defNew)).toBe(true);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'six03' AND day = ${today}::date`;

      // Pass 2: commits deferred publish -> saveTerminalCursor MUST happen strictly before delete(defOld).
      const pass2 = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "def-2",
        onTerminalCursor: (record) =>
          Effect.sync(() => {
            expect(defR2.objects.has(defOld)).toBe(true);
            expect(record.checkpointStatePath).toBe(defNew);
            events.push("saveTerminalCursor:committed");

            return true;
          }),
        runner: {
          runChunk: () => Effect.die(new Error("deferred publish must not re-crawl")),
        },
        progressStore: defR2.progressStore,
        checkpointStateStore: defStore,
      });

      expect(pass2).toMatchObject({ status: "published", accepted: 330, yards: 1 });
      const saveIdx = events.indexOf("saveTerminalCursor:committed");
      const delOldIdx = events.indexOf(`delete:${defOld}`);
      expect(saveIdx).toBeGreaterThanOrEqual(0);
      expect(delOldIdx).toBeGreaterThan(saveIdx);
      expect([...defR2.objects.keys()]).toEqual([defNew]);

      // 3. Deferred publish where onTerminalCursor returns false -> old terminal state MUST survive!
      const scYard = makeYard("scotts", "SC-1", "Scotts Yard", "Nashville", "TN");

      yield* seedSourceCensusBaseline({
        source: "scotts",
        runId: "prev-sc",
        publishedAt: Date.now() - 86_400_000,
        accepted: 330,
        sha256: "f".repeat(64),
        yards: [{ code: "SC-1", accepted: 330 }],
      });

      const scCars = Array.from({ length: 330 }, (_, i) =>
        makeVehicle("scotts", "SC-1", "1SCOTTS00", i + 1, arrivalIso),
      );

      const scR2 = createMockR2();
      const scOld = "terminal-checkpoint-state/v1/scotts/prev-sc/00000000-0001.json.gz";
      const scNew = "terminal-checkpoint-state/v1/scotts/sc-1/00000000-0002.json.gz";
      scR2.objects.set(scOld, "gzip:sc-old");

      const scStore = {
        load: (path: string) => readCheckpointState(scR2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(scR2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(scR2.bucket, paths).pipe(Effect.ignore),
      };

      const scPass1 = yield* runSourceDailyIngestion({
        source: "scotts",
        day: today,
        runId: "sc-1",
        deadlineMs: Date.now() - 1000,
        loadPreviousCursor: () =>
          Effect.succeed({ source: "scotts", phase: "complete", statePath: scOld }),
        onTerminalCursor: () => Effect.succeed(false),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "scotts",
              status: "complete",
              terminal: true,
              cursor: { source: "scotts", phase: "complete", statePath: scNew },
              checkpointStatePath: scNew,
              checkpointState: "gzip:sc-new",
              pagesProcessed: 1,
              raw: scCars.length,
              processed: scCars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: scCars,
              yards: [scYard],
              observedVins: [],
              errors: [],
            }),
        },
        progressStore: scR2.progressStore,
        checkpointStateStore: scStore,
      });

      expect(scPass1.status).toBe("held");

      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - 120000,
            last_completed_at = last_completed_at - 120000
        WHERE source = 'scotts' AND day = ${today}::date`;

      const scPass2 = yield* runSourceDailyIngestion({
        source: "scotts",
        day: today,
        runId: "sc-2",
        onTerminalCursor: () => Effect.succeed(false),
        runner: {
          runChunk: () => Effect.die(new Error("deferred publish must not re-crawl")),
        },
        progressStore: scR2.progressStore,
        checkpointStateStore: scStore,
      });

      expect(scPass2).toMatchObject({ status: "published", accepted: 330, yards: 1 });
      expect(scR2.objects.has(scOld)).toBe(true);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("Worker isolate never gunzips packed cursors to discover checkpointStatePath", async () => {
  // Static guarantee: census-driver.ts must not import gunzipSync or node:zlib.
  const driverSource = await Bun.file(new URL("./census-driver.ts", import.meta.url)).text();
  expect(driverSource).not.toContain("gunzipSync");
  expect(driverSource).not.toContain("node:zlib");

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 70,
        sha256: "e".repeat(64),
        yards: [{ code: "CM-1", accepted: 70 }],
      });

      const r2 = createMockR2();
      const prevState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0001.json.gz";
      const midState = "checkpoint-state/v1/citymotors/cm-nogunzip/00000000-0002.json.gz";

      const finalState =
        "terminal-checkpoint-state/v1/citymotors/cm-nogunzip/00000000-0003.json.gz";

      r2.objects.set(prevState, "gzip:prev-state");

      const stateStore = {
        load: (path: string) => readCheckpointState(r2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(r2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(Effect.ignore),
      };

      // Opaque invalid-gzip strings prove the Worker relies purely on explicit
      // checkpointStatePath metadata and never attempts to gunzip cursor strings.
      const opaquePrevCursor = "gzip:NOT-REAL-GZIP-PREV";
      const opaqueMidCursor = "gzip:NOT-REAL-GZIP-MID";
      const opaqueFinalCursor = "gzip:NOT-REAL-GZIP-FINAL";

      const cars = Array.from({ length: 70 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMNOGZ00", i + 1, arrivalIso),
      );

      const savedRecords: TerminalCursorRecord[] = [];
      let step = 0;

      const outcome = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-nogunzip",
        loadPreviousCursorRecord: () =>
          Effect.succeed({
            status: "found" as const,
            record: {
              version: 1,
              source: "citymotors",
              day: "2026-12-25",
              runId: "prev-cm",
              publishedAt: Date.now() - 86_400_000,
              terminalCursor: opaquePrevCursor,
              checkpointStatePath: prevState,
            },
          }),
        onTerminalCursor: (record) =>
          Effect.sync(() => {
            savedRecords.push(record);

            return true;
          }),
        runner: {
          runChunk: (req) => {
            step += 1;

            if (step === 1) {
              expect(req.previousCursor).toBe(opaquePrevCursor);
              expect(req.checkpointStatePath).toBe(prevState);
              expect(req.checkpointState).toBe("gzip:prev-state");

              return Effect.succeed({
                source: "citymotors",
                status: "paused",
                terminal: false,
                cursor: opaqueMidCursor,
                checkpointStatePath: midState,
                checkpointState: "gzip:mid-state",
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            }

            if (step === 2) {
              // Chunk 2 returns opaque gzip cursor + explicit checkpointStatePath with NO new checkpointState.
              expect(req.checkpointStatePath).toBe(midState);
              expect(req.checkpointState).toBe("gzip:mid-state");

              return Effect.succeed({
                source: "citymotors",
                status: "paused",
                terminal: false,
                cursor: opaqueMidCursor,
                checkpointStatePath: midState,
                pagesProcessed: 1,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: [],
              });
            }

            expect(req.checkpointStatePath).toBe(midState);
            expect(req.checkpointState).toBe("gzip:mid-state");

            return Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: opaqueFinalCursor,
              checkpointStatePath: finalState,
              checkpointState: "gzip:final-state",
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
      });

      expect(outcome).toMatchObject({ status: "published", accepted: 70, yards: 1 });
      expect(savedRecords).toHaveLength(1);
      expect(savedRecords[0]?.checkpointStatePath).toBe(finalState);
      expect([...r2.objects.keys()]).toEqual([finalState]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("failed pre-staging manifest save does NOT delete the new terminal checkpoint state before publish finishes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 1050,
        sha256: "a".repeat(64),
        yards: [{ code: "CM-1", accepted: 1050 }],
      });

      const r2 = createMockR2();
      const prevState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0001.json.gz";
      const newState = "terminal-checkpoint-state/v1/citymotors/cm-prestage/00000000-0002.json.gz";
      r2.objects.set(prevState, "gzip:prev-state");

      const stateStore = {
        load: (path: string) => readCheckpointState(r2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(r2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(Effect.ignore),
      };

      // >= 1000 vehicles forces streamedParts.length > 0 so the pre-staging manifest
      // save runs right before openSourceCensus/staging, and fails on R2 PUT!
      const cars = Array.from({ length: 1050 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMPRE000", i + 1, arrivalIso),
      );

      r2.failNextPut((key) => key === `progress/v2/${today}/citymotors.json`, 1);

      const savedRecords: TerminalCursorRecord[] = [];

      const outcome = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-prestage",
        loadPreviousCursorRecord: () =>
          Effect.succeed({
            status: "found" as const,
            record: {
              version: 1,
              source: "citymotors",
              day: "2026-12-25",
              runId: "prev-cm",
              publishedAt: Date.now() - 86_400_000,
              terminalCursor: { source: "citymotors", phase: "complete", statePath: prevState },
              checkpointStatePath: prevState,
            },
          }),
        onTerminalCursor: (record) =>
          Effect.sync(() => {
            savedRecords.push(record);

            return true;
          }),
        runner: {
          runChunk: () =>
            Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: { source: "citymotors", phase: "complete", statePath: newState },
              checkpointStatePath: newState,
              checkpointState: "gzip:new-terminal-state",
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [],
              errors: [],
            }),
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
      });

      expect(outcome).toMatchObject({ status: "published", accepted: 1050, yards: 1 });
      expect(savedRecords).toHaveLength(1);
      expect(savedRecords[0]?.checkpointStatePath).toBe(newState);
      // CRITICAL: newState MUST still exist intact in R2 so the next run does not cold-crawl!
      expect(r2.objects.get(newState)).toBe("gzip:new-terminal-state");
      expect(r2.objects.has(prevState)).toBe(false);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("loadPreviousCursorRecord retries transient R2 errors, holds on persistent read_error or corrupt cursor, and starts cold only when genuinely missing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yard = makeYard("citymotors", "CM-1", "City Motors", "Detroit", "MI");

      yield* seedSourceCensusBaseline({
        source: "citymotors",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        accepted: 70,
        sha256: "b".repeat(64),
        yards: [{ code: "CM-1", accepted: 70 }],
      });

      const cars = Array.from({ length: 70 }, (_, i) =>
        makeVehicle("citymotors", "CM-1", "1CMCURS00", i + 1, arrivalIso),
      );

      const r2 = createMockR2();
      const cursorKey = terminalCursorKey("citymotors");
      const prevState = "terminal-checkpoint-state/v1/citymotors/prev-cm/00000000-0001.json.gz";
      r2.objects.set(prevState, "gzip:prev-state");

      yield* storeTerminalCursor(r2.bucket, {
        version: 1,
        source: "citymotors",
        day: "2026-12-26",
        runId: "prev-cm",
        publishedAt: Date.now() - 86_400_000,
        terminalCursor: { source: "citymotors", phase: "complete", statePath: prevState },
        checkpointStatePath: prevState,
      });

      const stateStore = {
        load: (path: string) => readCheckpointState(r2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(r2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(Effect.ignore),
      };

      // 1. Persistent R2 read_error -> retries through backoff and holds with 0 chunk calls!
      let cursorReads = 0;
      let chunkCalls = 0;
      r2.failNextGet((key) => key === cursorKey, 4);

      const heldReadErr = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-cursor-err-1",
        loadPreviousCursorRecord: () => {
          cursorReads += 1;

          return readTerminalCursor(r2.bucket, "citymotors");
        },
        runner: {
          runChunk: () => {
            chunkCalls += 1;

            return Effect.die(
              new Error("runner.runChunk must not start cold on terminal cursor read_error"),
            );
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(heldReadErr).toEqual({
        source: "citymotors",
        day: today,
        runId: "cm-cursor-err-1",
        status: "held",
        error: formatStorageUnavailableCooldownError(1),
      });
      expect(cursorReads).toBe(4);
      expect(chunkCalls).toBe(0);

      // 2. Corrupt terminal cursor JSON -> fails closed / holds immediately with 0 chunk calls!
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'citymotors' AND day = ${today}::date`;

      const savedValidCursorText = r2.objects.get(cursorKey) ?? "";
      r2.objects.set(cursorKey, "{corrupt-json");
      cursorReads = 0;

      const heldCorrupt = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-cursor-corrupt",
        loadPreviousCursorRecord: () => {
          cursorReads += 1;

          return readTerminalCursor(r2.bucket, "citymotors");
        },
        runner: {
          runChunk: () => {
            chunkCalls += 1;

            return Effect.die(
              new Error("runner.runChunk must not start cold on corrupt terminal cursor"),
            );
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(heldCorrupt).toEqual({
        source: "citymotors",
        day: today,
        runId: "cm-cursor-corrupt",
        status: "held",
        error: formatStorageUnavailableCooldownError(2),
      });
      expect(cursorReads).toBe(1);
      expect(chunkCalls).toBe(0);

      // 3. Transient R2 read_error (2 failures then success) -> retries and loads cursor!
      yield* sql`UPDATE inventory.ingestion_source_day
        SET last_started_at = last_started_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000},
            last_completed_at = last_completed_at - ${STORAGE_UNAVAILABLE_COOLDOWN_MS + 1000}
        WHERE source = 'citymotors' AND day = ${today}::date`;

      r2.objects.set(cursorKey, savedValidCursorText);
      r2.failNextGet((key) => key === cursorKey, 2);
      cursorReads = 0;

      const transientOk = yield* runSourceDailyIngestion({
        source: "citymotors",
        day: today,
        runId: "cm-cursor-retry-ok",
        loadPreviousCursorRecord: () => {
          cursorReads += 1;

          return readTerminalCursor(r2.bucket, "citymotors");
        },
        onTerminalCursor: () => Effect.succeed(true),
        runner: {
          runChunk: (req) => {
            expect(req.previousCursor).toEqual({
              source: "citymotors",
              phase: "complete",
              statePath: prevState,
            });
            expect(req.checkpointStatePath).toBe(prevState);
            expect(req.checkpointState).toBe("gzip:prev-state");

            return Effect.succeed({
              source: "citymotors",
              status: "complete",
              terminal: true,
              cursor: { source: "citymotors", phase: "complete", statePath: prevState },
              checkpointStatePath: prevState,
              pagesProcessed: 1,
              raw: cars.length,
              processed: cars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: cars,
              yards: [yard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
        partIoBackoffMs: [5, 10, 15],
        sleep: () => Effect.void,
      });

      expect(transientOk).toMatchObject({ status: "published", accepted: 70, yards: 1 });
      expect(cursorReads).toBe(3);

      // 4. Genuinely missing terminal cursor (404) -> starts cold cleanly!
      const sixYard = makeYard("six03", "S603-1", "Six03 Yard", "Manchester", "NH");

      yield* seedSourceCensusBaseline({
        source: "six03",
        runId: "prev-six03",
        publishedAt: Date.now() - 86_400_000,
        accepted: 330,
        sha256: "c".repeat(64),
        yards: [{ code: "S603-1", accepted: 330 }],
      });

      const sixCars = Array.from({ length: 330 }, (_, i) =>
        makeVehicle("six03", "S603-1", "1SIXMISS0", i + 1, arrivalIso),
      );

      const missingR2 = createMockR2();
      let sawChunk = false;
      let sawPreviousCursor: ChunkRequest["previousCursor"] = undefined;

      const coldStartOk = yield* runSourceDailyIngestion({
        source: "six03",
        day: today,
        runId: "six03-cold-missing",
        loadPreviousCursorRecord: () => readTerminalCursor(missingR2.bucket, "six03"),
        onTerminalCursor: () => Effect.succeed(true),
        runner: {
          runChunk: (req) => {
            sawChunk = true;
            sawPreviousCursor = req.previousCursor;

            return Effect.succeed({
              source: "six03",
              status: "complete",
              terminal: true,
              cursor: { source: "six03", phase: "complete" },
              pagesProcessed: 1,
              raw: sixCars.length,
              processed: sixCars.length,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: sixCars,
              yards: [sixYard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: missingR2.progressStore,
      });

      expect(coldStartOk).toMatchObject({ status: "published", accepted: 330, yards: 1 });
      expect(sawChunk).toBe(true);
      expect(sawPreviousCursor).toBeUndefined();
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("Hollander with packed R2 checkpointState strips preserved yard via yardIssues, rewrites streamed parts, and finalizes terminal checkpoint state cleanly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupBaseSchema;

      const today = IngestionDay.make(new Date().toISOString().slice(0, 10));
      const arrivalIso = `${today}T12:00:00.000Z`;
      const yesterday = Date.now() - 86_400_000;

      const strickerRaw = HOLLANDER_YARDS.find((y) => y.code === "strickerauto");
      const healthyRaw = HOLLANDER_YARDS.find((y) => y.code !== "strickerauto");

      if (!strickerRaw || !healthyRaw) {
        throw new Error("Expected strickerauto and another Hollander yard in HOLLANDER_YARDS");
      }

      const toCensusYard = (raw: (typeof HOLLANDER_YARDS)[number]): CensusYard => ({
        source: "hollanderstores",
        code: raw.code,
        name: raw.name,
        operator: raw.operator,
        address: raw.address,
        city: raw.city,
        state: raw.state,
        postalCode: raw.postalCode,
        lat: raw.lat,
        lng: raw.lng,
        websiteUrl: raw.websiteUrl,
        phone: raw.phone,
        email: raw.email,
      });

      const strickerYard = toCensusYard(strickerRaw);
      const healthyYard = toCensusYard(healthyRaw);
      const healthyCount = Math.max(healthyRaw.minimum + 50, 1100);
      const strickerPriorCount = Math.max(strickerRaw.minimum + 50, 500);

      // Seed prior published inventory for BOTH yards so we can verify strickerauto's
      // prior inventory stays preserved while healthyYard publishes its new cars.
      const priorStrickerCars = Array.from({ length: strickerPriorCount }, (_, i) =>
        makeVehicle("hollanderstores", strickerYard.code, "1STRICKPR", i + 1, arrivalIso),
      );

      const priorHealthyCars = Array.from({ length: healthyCount }, (_, i) =>
        makeVehicle("hollanderstores", healthyYard.code, "1HLTHYPR0", i + 1, arrivalIso),
      );

      const baselineYards = HOLLANDER_YARDS.map((raw) => ({
        code: raw.code,
        accepted:
          raw.code === strickerYard.code
            ? strickerPriorCount
            : raw.code === healthyYard.code
              ? healthyCount
              : raw.minimum,
      }));

      yield* seedSourceCensusBaseline({
        source: "hollanderstores",
        runId: "prev-hol",
        publishedAt: yesterday,
        accepted: baselineYards.reduce((sum, y) => sum + y.accepted, 0),
        sha256: "a".repeat(64),
        yards: baselineYards,
      });

      const sql = yield* SqlClient.SqlClient;

      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [strickerYard],
            vehicles: priorStrickerCars,
            observedVins: priorStrickerCars.map((v) => v.vin),
          },
          yesterday,
          { source: "hollanderstores", code: strickerYard.code, keepsOwner: () => false },
        ),
      );

      yield* sql.withTransaction(
        reconcileYardInventory(
          {
            yards: [healthyYard],
            vehicles: priorHealthyCars,
            observedVins: priorHealthyCars.map((v) => v.vin),
          },
          yesterday,
          { source: "hollanderstores", code: healthyYard.code, keepsOwner: () => false },
        ),
      );

      const r2 = createMockR2();

      const prevTerminalState =
        "terminal-checkpoint-state/v1/hollanderstores/prev-hol/00000000-0000.json.gz";

      const midStatePath =
        "checkpoint-state/v1/hollanderstores/hol-packed-preserved/00000000-0001.json.gz";

      const finalTerminalState =
        "terminal-checkpoint-state/v1/hollanderstores/hol-packed-preserved/00000000-0002.json.gz";

      r2.objects.set(prevTerminalState, "gzip:prev-hol-state");

      const stateStore = {
        load: (path: string) => readCheckpointState(r2.bucket, path),
        save: (path: string, packed: string) => storeCheckpointState(r2.bucket, path, packed),
        delete: (paths: readonly string[]) =>
          deleteBucketKeys(r2.bucket, paths).pipe(Effect.ignore),
      };

      const packedMidState =
        "gzip:" +
        gzipSync(
          JSON.stringify({
            version: 1,
            preserved: [
              {
                code: strickerYard.code,
                reason: "strickerauto closing census drift exceeded bound",
              },
            ],
          }),
        ).toString("base64");

      const packedFinalState =
        "gzip:" +
        gzipSync(
          JSON.stringify({
            version: 1,
            preserved: [
              {
                code: strickerYard.code,
                reason: "strickerauto closing census drift exceeded bound",
              },
            ],
          }),
        ).toString("base64");

      // Chunk 1 emits >1000 vehicles mixing strickerauto + healthyYard so streamed parts
      // flush to R2 before chunk 2 marks strickerauto preserved via yardIssues + packed R2 state!
      const badStrickerCars = Array.from({ length: 150 }, (_, i) =>
        makeVehicle("hollanderstores", strickerYard.code, "1STRICKBD", i + 1, arrivalIso),
      );

      const newHealthyCars = Array.from({ length: healthyCount }, (_, i) =>
        makeVehicle("hollanderstores", healthyYard.code, "1HLTHYNW0", i + 1, arrivalIso),
      );

      const savedCursors: TerminalCursorRecord[] = [];
      let step = 0;

      const outcome = yield* runSourceDailyIngestion({
        source: "hollanderstores",
        day: today,
        runId: "hol-packed-preserved",
        loadPreviousCursorRecord: () =>
          Effect.succeed({
            status: "found" as const,
            record: {
              version: 1,
              source: "hollanderstores",
              day: "2026-12-26",
              runId: "prev-hol",
              publishedAt: yesterday,
              terminalCursor: "gzip:NOT-UNZIPPED-PREV",
              checkpointStatePath: prevTerminalState,
            },
          }),
        onTerminalCursor: (record) =>
          Effect.sync(() => {
            savedCursors.push(record);

            return true;
          }),
        runner: {
          runChunk: (req) => {
            step += 1;

            if (step === 1) {
              expect(req.checkpointStatePath).toBe(prevTerminalState);

              return Effect.succeed({
                source: "hollanderstores",
                status: "paused",
                terminal: false,
                cursor: "gzip:NOT-UNZIPPED-MID",
                checkpointStatePath: midStatePath,
                checkpointState: packedMidState,
                pagesProcessed: 2,
                raw: badStrickerCars.length + 950,
                processed: badStrickerCars.length + 950,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [...badStrickerCars, ...newHealthyCars.slice(0, 950)],
                yards: [strickerYard, healthyYard],
                observedVins: [],
                errors: [],
                yardIssues: [
                  {
                    code: strickerYard.code,
                    disposition: "preserved",
                    reason: "strickerauto closing census drift exceeded bound",
                  },
                ],
              });
            }

            expect(req.checkpointStatePath).toBe(midStatePath);
            expect(req.checkpointState).toBe(packedMidState);

            return Effect.succeed({
              source: "hollanderstores",
              status: "complete",
              terminal: true,
              cursor: "gzip:NOT-UNZIPPED-FINAL",
              checkpointStatePath: finalTerminalState,
              checkpointState: packedFinalState,
              pagesProcessed: 2,
              raw: newHealthyCars.length - 950,
              processed: newHealthyCars.length - 950,
              rejected: 0,
              duplicateVehicles: 0,
              vehicles: newHealthyCars.slice(950),
              yards: [healthyYard],
              observedVins: [],
              errors: [],
            });
          },
        },
        progressStore: r2.progressStore,
        checkpointStateStore: stateStore,
      });

      expect(outcome).toMatchObject({
        status: "published",
        accepted: healthyCount,
        yards: 1,
      });

      const publishedYards = yield* sql<{
        code: string;
        disposition: string;
        accepted: number;
      }>`SELECT code, disposition, accepted
        FROM inventory.source_census_published_yard
        WHERE source = 'hollanderstores'
        ORDER BY code COLLATE "C"`;

      const strickerPublished = publishedYards.find((y) => y.code === strickerYard.code);
      const healthyPublished = publishedYards.find((y) => y.code === healthyYard.code);

      expect(strickerPublished?.disposition).toBe("preserved");
      expect(healthyPublished).toEqual({
        code: healthyYard.code,
        disposition: "accepted",
        accepted: healthyCount,
      });

      // Prior strickerauto vehicles stay present; none of the 150 stripped badStrickerCars landed!
      const [strickerLiveCount] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE source = 'hollanderstores' AND location_code = ${strickerYard.code} AND missing_since_at IS NULL`;

      const [badStrickerCount] = yield* sql<{ n: number }>`
        SELECT count(*)::integer AS n FROM inventory.vehicle
        WHERE vin LIKE '1STRICKBD%'`;

      expect(strickerLiveCount?.n).toBe(strickerPriorCount);
      expect(badStrickerCount?.n).toBe(0);

      // Terminal cursor points at intact finalTerminalState; ephemeral midStatePath,
      // prevTerminalState, and all rewritten/obsolete streamed parts were pruned cleanly!
      expect(savedCursors).toHaveLength(1);
      expect(savedCursors[0]?.checkpointStatePath).toBe(finalTerminalState);
      expect(r2.objects.get(finalTerminalState)).toBe(packedFinalState);
      expect(r2.objects.has(midStatePath)).toBe(false);
      expect(r2.objects.has(prevTerminalState)).toBe(false);
      expect([...r2.objects.keys()]).toEqual([finalTerminalState]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
