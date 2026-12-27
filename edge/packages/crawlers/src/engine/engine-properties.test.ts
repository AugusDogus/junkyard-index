import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  VehicleResult,
  documentedOverride,
  rosterEnrichmentAgreed,
  type CensusVehicle,
  type PageRequest,
  type PaginationStructure,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { validCanonicalVin } from "./runner-step.ts";
import { ChunkRunOutcome, runEngineChunk, type PriorRunSnapshot } from "./runner.ts";
import { TransportFailure, type TransportAdapter } from "./transport.ts";

const SEED_COUNT = 2_000;

interface Rng {
  readonly next: () => number;
  readonly int: (min: number, max: number) => number;
  readonly chance: (p: number) => boolean;
  readonly pick: <T>(items: readonly T[]) => T;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;

  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: (p) => next() < p,
    pick: <T>(items: readonly T[]): T => {
      const idx = Math.floor(next() * items.length);
      const item = items[idx];

      if (item === undefined) throw new Error("Empty pick array");

      return item;
    },
  };
}

const SLICE_SPECS = [
  { key: "honda-civic", make: "HONDA", model: "CIVIC" },
  { key: "ford-focus", make: "FORD", model: "FOCUS" },
  { key: "toyota-camry", make: "TOYOTA", model: "CAMRY" },
  { key: "chevy-malibu", make: "CHEVROLET", model: "MALIBU" },
] as const;

const VALID_VIN_PREFIXES = ["1HGCM82633A", "1FAHP3F20GL", "4T1BF1FK5EU", "1G1ZD5ST7HF"] as const;

function makeVin(prefixIdx: number, serial: number): string {
  const prefix = VALID_VIN_PREFIXES[prefixIdx % VALID_VIN_PREFIXES.length] ?? "1HGCM82633A";

  return `${prefix}${String(serial).padStart(6, "0")}`;
}

function makeYard(code: string): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "PropTest Op",
    address: "100 Test Way",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://prop.test/${code}`,
    phone: null,
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount: 0,
  };
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  make: string,
  model: string,
  stockNumber: string,
  row = "1",
): CensusVehicle {
  return {
    source: "northwest",
    vin,
    year: 2019,
    make,
    model,
    color: "SILVER",
    stockNumber,
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

interface SimCar {
  readonly vin: string;
  readonly yardCode: string;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly identityKey: string;
  readonly row: string;
  readonly crash?: boolean;
  readonly isPlaceholder?: boolean;
}

type PageFault =
  | "none"
  | "timeout"
  | "http-403"
  | "http-404"
  | "http-429"
  | "http-503"
  | "stale-recovers"
  | "stale-persists"
  | "cached-empty-persists";

interface SimPage {
  readonly request: PageRequest;
  readonly openingCars: readonly SimCar[];
  readonly closingCars: readonly SimCar[];
  readonly openingFault: PageFault;
  readonly closingFault: PageFault;
  readonly openingEmptyConfirmed: boolean;
  readonly closingEmptyConfirmed: boolean;
  readonly discrepancies: readonly RosterEnrichmentDiscrepancy[];
}

const PAGINATION_MODES: readonly PaginationStructure[] = [
  { kind: "paged-list", closingScope: "full-yard" },
  { kind: "paged-list", closingScope: "bookends" },
  { kind: "single-response", verifiesCompleteTotal: true },
  { kind: "none", reason: "Property test none mode." },
];

async function runPropertySeed(seed: number): Promise<void> {
  const rng = createRng(seed);
  const yardCount = rng.int(1, 3);
  const yards = Array.from({ length: yardCount }, (_, idx) => makeYard(`y${idx}`));
  const pagination = rng.pick(PAGINATION_MODES);
  const maxPagesPerChunk = rng.int(1, 4);

  const priorCountsByYard = new Map<string, number>();
  const priorVehiclesByYard = new Map<string, CensusVehicle[]>();
  const priorVehiclesByYardSlice = new Map<string, CensusVehicle[]>();

  // Track ground-truth sets for invariant assertions
  const alwaysPresentByYard = new Map<string, Set<string>>();
  const everReadByYard = new Map<string, Set<string>>();
  const rosterConfirmedValidVinsByYard = new Map<string, Set<string>>();
  const priorSliceVinsByYard = new Map<string, Map<string, Set<string>>>();
  const absentFromEveryReadVins = new Set<string>();

  const simPages = new Map<string, SimPage>();
  const startPages: PageRequest[] = [];
  let vinSerial = seed * 100 + 1;

  // Optional cross-yard VIN shared between yard 0 and yard 1
  const crossYardVin = yardCount >= 2 && rng.chance(0.15) ? makeVin(0, vinSerial++) : null;

  for (let yIdx = 0; yIdx < yards.length; yIdx += 1) {
    const yard = yards[yIdx];

    if (yard === undefined) continue;

    const yardPrior: CensusVehicle[] = [];
    const yardAlwaysPresent = new Set<string>();
    const yardEverRead = new Set<string>();
    const yardRosterConfirmed = new Set<string>();
    const yardSlicePriorMap = new Map<string, Set<string>>();

    alwaysPresentByYard.set(yard.code, yardAlwaysPresent);
    everReadByYard.set(yard.code, yardEverRead);
    rosterConfirmedValidVinsByYard.set(yard.code, yardRosterConfirmed);
    priorSliceVinsByYard.set(yard.code, yardSlicePriorMap);

    // Occasionally leave a yard completely unvisited to test Rule B
    if (yIdx > 0 && rng.chance(0.08)) {
      priorCountsByYard.set(yard.code, 5);
      continue;
    }

    const sliceCount = pagination.kind === "single-response" ? 1 : rng.int(1, 3);
    const hasRosterJoin = rng.chance(0.25);

    for (let sIdx = 0; sIdx < sliceCount; sIdx += 1) {
      const spec = SLICE_SPECS[sIdx % SLICE_SPECS.length] ?? SLICE_SPECS[0];
      const pageKey = `${yard.code}-s${sIdx}`;
      const carCount = rng.int(0, 6);
      const openingCars: SimCar[] = [];
      const closingCars: SimCar[] = [];
      const slicePrior: CensusVehicle[] = [];
      const slicePriorVins = new Set<string>();

      for (let c = 0; c < carCount; c += 1) {
        const vin = makeVin(sIdx, vinSerial++);
        const stock = `STK-${yIdx}-${sIdx}-${c}`;

        const car: SimCar = {
          vin,
          yardCode: yard.code,
          make: spec.make,
          model: spec.model,
          stock,
          identityKey: vin,
          row: "1",
        };

        openingCars.push(car);

        // Build prior snapshot for this car so unreadable slices can preserve it
        const priorVehicle = makeVehicle(vin, yard, spec.make, spec.model, stock);
        yardPrior.push(priorVehicle);
        slicePrior.push(priorVehicle);
        slicePriorVins.add(vin);

        // Decide whether car survives closing unchanged, moves row, or is removed on closing
        const closingRoll = rng.next();

        if (closingRoll < 0.85) {
          closingCars.push(car);
        } else if (closingRoll < 0.94) {
          closingCars.push({ ...car, row: "9" });
        }
      }

      // Occasionally inject a cross-yard VIN ONLY on closing to verify Rule A catches closing collisions!
      if (crossYardVin !== null && sIdx === 0 && (yIdx === 0 || yIdx === 1)) {
        const sharedCar: SimCar = {
          vin: crossYardVin,
          yardCode: yard.code,
          make: spec.make,
          model: spec.model,
          stock: `SHARED-${yIdx}`,
          identityKey: crossYardVin,
          row: "1",
        };

        if (rng.chance(0.5)) openingCars.push(sharedCar);
        closingCars.push(sharedCar);
      }

      // Inject occasional duplicate, placeholder VIN, throwing row, or blank identityKey
      if (openingCars.length > 0 && rng.chance(0.15)) {
        const first = openingCars[0];

        if (first !== undefined) {
          openingCars.push({ ...first, identityKey: `${first.identityKey}-dup` });
        }
      }

      if (rng.chance(0.15)) {
        openingCars.push({
          vin: "00000000000000000",
          yardCode: yard.code,
          make: spec.make,
          model: spec.model,
          stock: "PH-1",
          identityKey: `ph-${yIdx}-${sIdx}`,
          row: "1",
          isPlaceholder: true,
        });
      }

      if (rng.chance(0.12)) {
        openingCars.push({
          vin: makeVin(sIdx, vinSerial++),
          yardCode: yard.code,
          make: spec.make,
          model: spec.model,
          stock: "CRASH-1",
          identityKey: `crash-${yIdx}-${sIdx}`,
          row: "1",
          crash: true,
        });
      }

      if (rng.chance(0.12)) {
        const blankIdVin = makeVin(sIdx, vinSerial++);
        absentFromEveryReadVins.add(blankIdVin);
        openingCars.push({
          vin: blankIdVin,
          yardCode: yard.code,
          make: spec.make,
          model: spec.model,
          stock: "BLANK-ID",
          identityKey: "   ",
          row: "1",
        });
      }

      // Add a never-read VIN to track Invariant 2 (absent from every read)
      const ghostVin = makeVin(sIdx, vinSerial++);
      absentFromEveryReadVins.add(ghostVin);

      // Optional AuthoritativeRosterJoin discrepancies on slice 0
      const discrepancies: RosterEnrichmentDiscrepancy[] = [];

      if (hasRosterJoin && sIdx === 0) {
        const rosterConfirmedVin = makeVin(sIdx, vinSerial++);
        const rosterConfirmedStock = `RST-${yIdx}-CONFIRMED`;

        const priorRosterVehicle = makeVehicle(
          rosterConfirmedVin,
          yard,
          spec.make,
          spec.model,
          rosterConfirmedStock,
        );

        yardPrior.push(priorRosterVehicle);
        yardRosterConfirmed.add(rosterConfirmedVin);

        const joinOutcome = AuthoritativeRosterJoin.join({
          yardCode: yard.code,
          authoritativeRoster: [
            {
              stockNumber: rosterConfirmedStock,
              year: 2019,
              make: spec.make,
              model: spec.model,
              row: "r1",
            },
            {
              stockNumber: `RST-${yIdx}-NEW`,
              year: 2020,
              make: spec.make,
              model: spec.model,
              row: "r2",
            },
            ...(rng.chance(0.3)
              ? [{ stockNumber: "  ", year: 2020, make: spec.make, model: spec.model, row: "r3" }]
              : []),
          ],
          enrichmentList: [
            {
              stockNumber: `ENRICH-ONLY-${yIdx}`,
              vin: makeVin(sIdx, vinSerial++),
              year: 2018,
              make: spec.make,
              model: spec.model,
              enrichment: "e1",
            },
          ],
          merge: (r, e) => rosterEnrichmentAgreed(`${r}:${e}`),
        });

        for (const d of joinOutcome.discrepancies) discrepancies.push(d);
      }

      // Pick random opening & closing faults
      const faultPool: readonly PageFault[] = [
        "none",
        "none",
        "none",
        "none",
        "none",
        "none",
        "timeout",
        "http-403",
        "http-404",
        "http-429",
        "http-503",
        "stale-recovers",
        "stale-persists",
        "cached-empty-persists",
      ];

      const openingFault = rng.pick(faultPool);
      const closingFault = rng.chance(0.75) ? "none" : rng.pick(faultPool);

      const useSlice = sliceCount > 1;
      const omitAdvertisedCount = useSlice && rng.chance(0.1);

      const shortfallDelta =
        useSlice && !omitAdvertisedCount && rng.chance(0.1) ? rng.int(1, 3) : 0;

      const request: PageRequest = {
        key: pageKey,
        kind: rng.chance(0.2) ? "enrichment" : "listing",
        url: `https://prop.test/${pageKey}`,
        expectedMime: "application/json",
        yardCode: yard.code,
        slice: useSlice
          ? {
              key: spec.key,
              make: spec.make,
              model: spec.model,
              advertisedCount: omitAdvertisedCount ? undefined : slicePrior.length + shortfallDelta,
            }
          : undefined,
      };

      const openingEmptyConfirmed = openingCars.length === 0 && rng.chance(0.6);
      const closingEmptyConfirmed = closingCars.length === 0 && rng.chance(0.6);

      priorVehiclesByYardSlice.set(`${yard.code}::${spec.key}`, slicePrior);
      yardSlicePriorMap.set(spec.key, slicePriorVins);

      simPages.set(pageKey, {
        request,
        openingCars,
        closingCars,
        openingFault,
        closingFault,
        openingEmptyConfirmed,
        closingEmptyConfirmed,
        discrepancies,
      });
      startPages.push(request);
    }

    priorCountsByYard.set(yard.code, yardPrior.length);
    priorVehiclesByYard.set(yard.code, yardPrior);
  }

  // Track actual live reads served by transport to verify Invariants 1, 2, 4 precisely
  const observedOnOpeningByPage = new Map<string, Set<string>>();
  const observedOnClosingByPage = new Map<string, Set<string>>();
  const succeededOpeningPages = new Set<string>();
  const succeededClosingPages = new Set<string>();
  const pageHitCounts = new Map<string, number>();

  const adapter: TransportAdapter = {
    kind: "http",
    name: "prop-sim",
    send: (req) => {
      const pageKey = req.url.replace("https://prop.test/", "");
      const sim = simPages.get(pageKey);

      if (sim === undefined) {
        return Effect.fail(TransportFailure.NetworkError({ url: req.url, detail: "Unknown page" }));
      }

      const isBypass = req.headers["cache-control"] === "no-cache";
      const hitKey = `${pageKey}::${isBypass ? "bypass" : "normal"}`;
      const prevHits = pageHitCounts.get(hitKey) ?? 0;
      pageHitCounts.set(hitKey, prevHits + 1);

      // Determine whether this request belongs to opening or closing by whether opening already succeeded
      const isClosingAttempt = succeededOpeningPages.has(pageKey);
      const fault = isClosingAttempt ? sim.closingFault : sim.openingFault;

      const jsonResp = (
        status: number,
        body: string,
        extraHeaders?: Readonly<Record<string, string>>,
      ) =>
        Effect.succeed({
          status,
          finalUrl: req.url,
          headers: { "content-type": "application/json", ...extraHeaders },
          body,
          bytes: body.length,
        });

      if (fault === "timeout") {
        return Effect.fail(
          TransportFailure.Timeout({ timeoutMs: req.timeoutMs, url: req.url, detail: "Timeout" }),
        );
      }

      if (fault === "http-403") return jsonResp(403, "{}");

      if (fault === "http-404") return jsonResp(404, "{}");

      if (fault === "http-429" && prevHits === 0)
        return jsonResp(429, "{}", { "retry-after": "5" });

      if (fault === "http-503") return jsonResp(503, "{}");

      if ((fault === "stale-recovers" && !isBypass) || fault === "stale-persists") {
        return jsonResp(200, JSON.stringify({ stale: true }), {
          "cf-cache-status": "STALE",
          age: "7200",
        });
      }

      if (fault === "cached-empty-persists") {
        return jsonResp(200, JSON.stringify({ empty: true }), {
          "cf-cache-status": "HIT",
          age: "60",
        });
      }

      return jsonResp(200, JSON.stringify({ ok: true }), { "cf-cache-status": "MISS", age: "0" });
    },
  };

  const definition: SourceDefinition<SimCar, undefined> = {
    source: "northwest",
    yards: { kind: "static", yards },
    site: {
      baseUrl: "https://prop.test",
      platform: "prop-sim",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(0, "In-memory deterministic property test."),
        maxPagesPerChunk: documentedOverride(
          maxPagesPerChunk,
          "Vary chunk resume boundaries across property seeds.",
        ),
      },
    },
    pagination,
    start: () => ({ pages: startPages, initialState: undefined }),
    read: (page, body, ctx) => {
      const baseKey = page.key.startsWith("closing::")
        ? page.key.slice("closing::".length)
        : page.key;

      const sim = simPages.get(baseKey);

      if (sim === undefined) return { cars: [] };

      const textBody = body.body instanceof ReadableStream ? "" : body.body;

      if (textBody.includes('"empty":true')) {
        return { cars: [] };
      }

      const rawList = ctx.isSecondRead ? sim.closingCars : sim.openingCars;

      // Only record live read observations when the response is NOT a stale response being retried
      if (textBody.includes('"ok":true')) {
        const validSet = new Set<string>();

        for (const car of rawList) {
          if (
            car.crash !== true &&
            car.isPlaceholder !== true &&
            car.identityKey.trim().length > 0 &&
            validCanonicalVin(car.vin, 2019) !== null
          ) {
            validSet.add(car.vin);
            everReadByYard.get(car.yardCode)?.add(car.vin);
          }
        }

        if (ctx.isSecondRead) {
          succeededClosingPages.add(baseKey);
          observedOnClosingByPage.set(baseKey, validSet);
        } else {
          succeededOpeningPages.add(baseKey);
          observedOnOpeningByPage.set(baseKey, validSet);
        }
      }

      return {
        cars: rawList.map((car) => ({
          yardCode: car.yardCode,
          identityKey: car.identityKey,
          row: car,
        })),
        enrichmentDiscrepancies: ctx.isSecondRead ? undefined : sim.discrepancies,
        empty:
          rawList.length === 0 &&
          (ctx.isSecondRead ? sim.closingEmptyConfirmed : sim.openingEmptyConfirmed)
            ? { kind: "confirmed-empty" }
            : undefined,
      };
    },
    toVehicle: (row, y) => {
      if (row.crash === true) throw new Error(`Injected crash for ${row.vin}`);

      return VehicleResult.accepted(
        makeVehicle(row.vin, y, row.make, row.model, row.stock, row.row),
      );
    },
  };

  const priorState: PriorRunSnapshot = {
    priorCountsByYard,
    priorVehiclesByYard,
    priorVehiclesByYardSlice,
  };

  const store = createInMemoryPartStore();
  let clockMs = 1_700_000_000_000;
  let cursor = null;
  let chunks = 0;
  const maxChunks = 60;
  let terminal: ChunkRunOutcome | null = null;
  let transientAdvances = 0;
  const injectExpiryAtChunk = rng.chance(0.08) ? 2 : -1;

  while (chunks < maxChunks) {
    chunks += 1;

    if (chunks === injectExpiryAtChunk) {
      clockMs += 24 * 60 * 60 * 1_000 + 1_000;
    }

    const out: ChunkRunOutcome = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: `prop-${seed}`,
        cursor,
        partStore: store,
        transports: { adapters: new Map([["http", adapter]]) },
        priorState,
        now: () => clockMs,
        sleep: (ms) =>
          Effect.sync(() => {
            clockMs += ms;
          }),
      }),
    );

    if (ChunkRunOutcome.$is("Continue")(out)) {
      cursor = structuredClone(out.cursor);
      continue;
    }

    if (ChunkRunOutcome.$is("Defer")(out) && transientAdvances < 2) {
      transientAdvances += 1;
      clockMs += out.deferMs;
      cursor = structuredClone(out.cursor);
      continue;
    }

    terminal = out;
    break;
  }

  // INVARIANT 6: Every crawl terminates cleanly (never infinite loops)
  expect(terminal, `Seed ${seed}: failed to terminate within ${maxChunks} chunks`).not.toBeNull();

  if (terminal === null || !ChunkRunOutcome.$is("Complete")(terminal)) return;

  // Build always-present valid VINs per yard (present on EVERY live read of their page)
  for (const [pageKey, sim] of simPages) {
    const yardCode = sim.request.yardCode;

    if (yardCode === undefined) continue;

    const openSet = observedOnOpeningByPage.get(pageKey);
    const closeSet = observedOnClosingByPage.get(pageKey);

    if (openSet === undefined) continue;

    for (const vin of openSet) {
      if (closeSet === undefined || closeSet.has(vin)) {
        alwaysPresentByYard.get(yardCode)?.add(vin);
      }
    }
  }

  // Read all final published vehicles from R2 parts
  const publishedByYard = new Map<string, Set<string>>();
  const globalPublishedVinToYard = new Map<string, string>();

  for (const ref of terminal.vehicleParts) {
    const entries = await Effect.runPromise(EngineProgress.readVehiclePart(store, ref));

    for (const entry of entries) {
      const code = entry.vehicle.locationCode;
      const vin = entry.vehicle.vin.toUpperCase();

      // INVARIANT 3: No valid VIN is published in two different yards
      const existingYard = globalPublishedVinToYard.get(vin);

      if (existingYard !== undefined) {
        expect(
          existingYard,
          `Seed ${seed}: VIN ${vin} published in both ${existingYard} and ${code}`,
        ).toBe(code);
      } else {
        globalPublishedVinToYard.set(vin, code);
      }

      let set = publishedByYard.get(code);

      if (set === undefined) {
        set = new Set<string>();
        publishedByYard.set(code, set);
      }

      set.add(vin);
    }
  }

  for (const outcome of terminal.outcomes) {
    if (VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      // Kept yards must have ZERO vehicles in final vehicleParts
      expect(
        publishedByYard.get(outcome.code)?.size ?? 0,
        `Seed ${seed}: KeptYard ${outcome.code} leaked vehicles into vehicleParts`,
      ).toBe(0);
      continue;
    }

    const code = outcome.yard.code;
    const publishedSet = publishedByYard.get(code) ?? new Set<string>();
    const keptSet = new Set(outcome.keptVehicles.map((k) => k.vin.toUpperCase()));
    const everRead = everReadByYard.get(code) ?? new Set<string>();
    const rosterConfirmed = rosterConfirmedValidVinsByYard.get(code) ?? new Set<string>();

    // Rule A: Kept and Published NEVER overlap
    for (const keptVin of keptSet) {
      expect(
        publishedSet.has(keptVin),
        `Seed ${seed}: yard ${code} has VIN ${keptVin} in both Published and Kept`,
      ).toBe(false);
    }

    // INVARIANT 1: Every car present in every read is published or kept
    for (const vin of alwaysPresentByYard.get(code) ?? []) {
      expect(
        publishedSet.has(vin) || keptSet.has(vin),
        `Seed ${seed}: yard ${code} dropped always-present VIN ${vin}`,
      ).toBe(true);
    }

    // INVARIANT 2 & 4: Nothing absent from every read (and not roster-confirmed) is stamped today
    for (const pubVin of publishedSet) {
      expect(
        everRead.has(pubVin) || rosterConfirmed.has(pubVin),
        `Seed ${seed}: yard ${code} stamped unread VIN ${pubVin} as observed today`,
      ).toBe(true);
      expect(
        absentFromEveryReadVins.has(pubVin),
        `Seed ${seed}: yard ${code} published ghost VIN ${pubVin}`,
      ).toBe(false);
    }

    for (const keptVin of keptSet) {
      expect(
        absentFromEveryReadVins.has(keptVin),
        `Seed ${seed}: yard ${code} kept ghost VIN ${keptVin}`,
      ).toBe(false);
    }

    // INVARIANT 5: An unreadable part never shrinks a yard (every prior car of a preserved slice is published or kept)
    const sliceMap = priorSliceVinsByYard.get(code);

    for (const slice of outcome.preservedSlices) {
      const priorVins = sliceMap?.get(slice.sliceKey) ?? new Set<string>();

      for (const priorVin of priorVins) {
        expect(
          publishedSet.has(priorVin) || keptSet.has(priorVin),
          `Seed ${seed}: yard ${code} unreadable slice ${slice.sliceKey} shrank by losing prior VIN ${priorVin}`,
        ).toBe(true);
      }
    }
  }
}

describe("Generative property tests (2,000 deterministic seeds)", () => {
  test("all 6 core engine invariants hold across 2,000 randomized site & fault seeds", async () => {
    for (let seed = 1; seed <= SEED_COUNT; seed += 1) {
      await runPropertySeed(seed);
    }
  }, 15_000);
});
