import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Effect, Schema } from "effect";
import { createInMemoryPartStore } from "../testing/replay.ts";
import { VerifiedYardOutcomes } from "./brand.ts";
import { EngineProgress, type EngineCursorEnvelope, type StagedVehicleEntry } from "./progress.ts";
import {
  AuthoritativeRosterJoin,
  PageBody,
  VehicleResult,
  documentedOverride,
  rosterEnrichmentAgreed,
  rosterEnrichmentConflict,
  type CensusVehicle,
  type IngestionDay,
  type PageRequest,
  type PriorRunSnapshot,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import { createHttpTransportAdapter } from "./transport.ts";

/**
 * Tear stateful model test for the simplified crawler engine ("Time decides who's gone").
 * Random sequences over >= 6 nights with two yards, slices, stated totals,
 * asymmetric joins, arrivals/departures, a sold-out model leaving the menu,
 * a recurring bad row, faults, and mid-crawl crash/resume.
 */

type FaultKind =
  | "none"
  | "slice_404"
  | "slice_stale_hit_no_age"
  | "slice_short_one"
  | "bad_row_exact_stock"
  | "bad_row_exact_vin"
  | "join_lag_and_conflict"
  | "cross_yard_seen_beats_kept"
  | "cross_yard_seen_both_prior_b"
  | "cross_yard_seen_both_tie_first"
  | "stated_total_way_off"
  | "truncating_search_split"
  | "truncating_search_leaf_cap";

type LotChange = "arrive_a" | "leave_a" | "sell_out_camry" | "arrive_b" | "leave_b";

type Act =
  | { readonly op: "mutate_lot"; readonly change: LotChange }
  | { readonly op: "run_night"; readonly fault: FaultKind; readonly crashMidCrawl: boolean };

interface PlainCar {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly yardCode: "yard-a" | "yard-b";
  readonly lastSeenNight: number;
}

interface NightRecord {
  readonly night: number;
  readonly fault: FaultKind;
  readonly crashMidCrawl: boolean;
  readonly camrySoldOut: boolean;
  readonly hadDepartedWithRecurringBadRow: boolean;
  readonly chunksUsed: number;
  readonly yardAStatus: "AcceptedYard" | "KeptYard" | "missing";
  readonly yardBStatus: "AcceptedYard" | "KeptYard" | "missing";
  readonly yardAPublished: readonly string[];
  readonly yardBPublished: readonly string[];
  readonly yardAKept: readonly string[];
  readonly yardBKept: readonly string[];
  readonly servedVinsA: readonly string[];
  readonly servedVinsB: readonly string[];
  readonly rosterConfirmedVinsB: readonly string[];
  readonly expectedKeptA: readonly string[];
  readonly expectedKeptB: readonly string[];
  readonly keptDatesPreserved: boolean;
  readonly crossYardVin: string | null;
  readonly warnings: readonly string[];
  readonly truncatingCapHits: number;
}

const VALID_VINS: readonly string[] = Array.from(
  { length: 24 },
  (_, i) => `1HGCM82633A10${String(i + 1).padStart(4, "0")}`,
);

const DAYS: readonly IngestionDay[] = [
  "2026-12-01",
  "2026-12-02",
  "2026-12-03",
  "2026-12-04",
  "2026-12-05",
  "2026-12-06",
  "2026-12-07",
  "2026-12-08",
  "2026-12-09",
  "2026-12-10",
  "2026-12-11",
  "2026-12-12",
  "2026-12-13",
  "2026-12-14",
  "2026-12-15",
];

const MODELS_A = ["Civic", "Accord", "Camry"] as const;

const makeYardDef = (code: "yard-a" | "yard-b"): YardDefinition => ({
  code,
  name: `Yard ${code}`,
  operator: "Test Yard",
  address: "100 Main St",
  city: "Austin",
  state: "TX",
  stateName: "Texas",
  postalCode: "78701",
  lat: 30.2672,
  lng: -97.7431,
  websiteUrl: `https://sim.example/${code}`,
  phone: "512-555-0100",
  email: null,
  service: { kind: "self_service" },
  initialMinimumCount: 1,
});

const YARD_A = makeYardDef("yard-a");
const YARD_B = makeYardDef("yard-b");

function makeVehicle(
  yard: YardDefinition,
  row: {
    readonly vin: string;
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly stock: string;
  },
  availableDate: string,
): CensusVehicle {
  return {
    source: "calton",
    vin: row.vin,
    year: row.year,
    make: row.make,
    model: row.model,
    color: "Blue",
    stockNumber: row.stock,
    imageUrl: null,
    availableDate,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row: "5",
    space: null,
    detailsUrl: yard.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

const SimRowSchema = Schema.Struct({
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  stock: Schema.String,
  bad: Schema.optionalKey(Schema.Boolean),
});

type SimRow = typeof SimRowSchema.Type;

const SIM_SILENT_CAP = 4;
const SIM_YEAR_MIN = 2015;
const SIM_YEAR_MAX = 2025;

const SimEnrichSchema = Schema.Struct({
  stock: Schema.String,
  vin: Schema.NullOr(Schema.String),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
});

type SimEnrichRow = typeof SimEnrichSchema.Type;

type SimEnrichQuery = {
  readonly yearMin: number;
  readonly yearMax: number;
  readonly model: string | null;
};

type SimState = {
  readonly rosterB: readonly SimRow[];
  readonly enrichQueries: Readonly<Record<string, SimEnrichQuery>>;
  readonly pendingEnrichB: number;
  readonly nextEnrichId: number;
  readonly enrichByStock: Readonly<Record<string, SimEnrichRow>>;
};

const SimPayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.optionalKey(
      Schema.Array(Schema.Struct({ model: Schema.String, count: Schema.Int })),
    ),
    rows: Schema.optionalKey(Schema.Array(SimRowSchema)),
    claimedTotal: Schema.optionalKey(Schema.Int),
    roster: Schema.optionalKey(Schema.Array(SimRowSchema)),
    enrichment: Schema.optionalKey(Schema.Array(SimEnrichSchema)),
  }),
);

const decodePayload = Schema.decodeUnknownSync(SimPayloadSchema);

function planSimEnrichBins(roster: readonly SimRow[]): readonly SimEnrichQuery[] {
  const byYear = new Map<number, number>();

  for (const row of roster) byYear.set(row.year, (byYear.get(row.year) ?? 0) + 1);

  const sorted = [...byYear.entries()].sort(([a], [b]) => a - b);

  if (sorted.length === 0) return [{ yearMin: SIM_YEAR_MIN, yearMax: SIM_YEAR_MAX, model: null }];

  const bins: SimEnrichQuery[] = [];
  let start = SIM_YEAR_MIN;
  let count = 0;

  for (const [year, n] of sorted) {
    if (count > 0 && count + n >= SIM_SILENT_CAP) {
      bins.push({ yearMin: start, yearMax: year - 1, model: null });
      start = year;
      count = n;
    } else {
      count += n;
    }
  }

  bins.push({ yearMin: start, yearMax: SIM_YEAR_MAX, model: null });

  return bins;
}

function makeSimEnrichPage(id: number, q: SimEnrichQuery): PageRequest {
  const params = new URLSearchParams({
    ymin: String(q.yearMin),
    ymax: String(q.yearMax),
  });

  if (q.model !== null) params.set("model", q.model);

  return {
    key: `enrich-b::${id}`,
    kind: "enrichment",
    url: `https://sim.example/b/enrichment?${params.toString()}`,
    expectedMime: "application/json",
    yardCode: "yard-b",
  };
}

const SIM_SOURCE: SourceDefinition<SimRow, SimState> = {
  source: "calton",
  yards: { kind: "static", yards: [YARD_A, YARD_B] },
  site: {
    baseUrl: "https://sim.example",
    platform: "sim",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(0, "In-memory Tear model runs without network delay."),
      maxPagesPerChunk: documentedOverride(
        2,
        "Force multi-chunk execution to exercise cursor resume.",
      ),
    },
  },
  start: () => ({
    pages: [
      {
        key: "dir-a",
        kind: "directory",
        url: "https://sim.example/a/menu",
        expectedMime: "application/json",
        yardCode: "yard-a",
      },
      {
        key: "roster-b",
        kind: "directory",
        url: "https://sim.example/b/roster",
        expectedMime: "application/json",
        yardCode: "yard-b",
      },
    ],
    initialState: {
      rosterB: [],
      enrichQueries: {},
      pendingEnrichB: 0,
      nextEnrichId: 0,
      enrichByStock: {},
    },
  }),
  read: (page, body, ctx) => {
    const payload = decodePayload(PageBody.readText(body));

    if (page.key === "dir-a") {
      const next: PageRequest[] = (payload.models ?? []).map((m) => ({
        key: `slice-a-${m.model.toLowerCase()}`,
        kind: "listing",
        url: `https://sim.example/a/model/${m.model.toLowerCase()}`,
        expectedMime: "application/json",
        yardCode: "yard-a",
        slice: {
          key: m.model.toLowerCase(),
          make: "Honda",
          model: m.model,
          advertisedCount: m.count,
        },
      }));

      return { next };
    }

    if (page.key === "roster-b") {
      const rosterB = payload.roster ?? [];
      const bins = planSimEnrichBins(rosterB);
      const enrichQueries: Record<string, SimEnrichQuery> = {};
      const next: PageRequest[] = [];

      for (let i = 0; i < bins.length; i += 1) {
        const bin = bins[i];

        if (bin === undefined) continue;
        enrichQueries[String(i)] = bin;
        next.push(makeSimEnrichPage(i, bin));
      }

      return {
        next,
        state: {
          rosterB,
          enrichQueries,
          pendingEnrichB: next.length,
          nextEnrichId: next.length,
          enrichByStock: {},
        },
      };
    }

    if (page.key.startsWith("enrich-b::")) {
      const id = page.key.slice("enrich-b::".length);
      const query = ctx.state.enrichQueries[id];

      if (query === undefined) throw new Error(`Unknown enrich-b query id "${id}".`);

      const nextQueries = new Map<string, SimEnrichQuery>(Object.entries(ctx.state.enrichQueries));
      nextQueries.delete(id);
      const remaining = Math.max(0, ctx.state.pendingEnrichB - 1);
      const rows = payload.enrichment ?? [];

      // Fail-closed silent cap check: a full-cap response is NEVER admitted without splitting.
      if (rows.length >= SIM_SILENT_CAP) {
        let children: readonly SimEnrichQuery[] | null = null;

        if (query.yearMin < query.yearMax) {
          const mid = Math.floor((query.yearMin + query.yearMax) / 2);
          children = [
            { yearMin: query.yearMin, yearMax: mid, model: query.model },
            { yearMin: mid + 1, yearMax: query.yearMax, model: query.model },
          ];
        } else if (query.model === null) {
          const models = new Set<string>();

          for (const r of ctx.state.rosterB) {
            if (r.year === query.yearMin) models.add(r.model);
          }

          for (const r of rows) models.add(r.model);

          const sortedModels = [...models].sort();
          children =
            sortedModels.length > 0
              ? sortedModels.map((model) => ({
                  yearMin: query.yearMin,
                  yearMax: query.yearMax,
                  model,
                }))
              : null;
        }

        if (children === null) {
          return {
            yardGuardFailure: {
              yardCode: "yard-b",
              reason: "owner-or-config-changed",
              detail: `Leaf enrichment query ${query.yearMin}..${query.yearMax} model=${String(query.model)} hit silent cap ${SIM_SILENT_CAP}.`,
            },
            state: {
              rosterB: [],
              enrichQueries: {},
              pendingEnrichB: 0,
              nextEnrichId: ctx.state.nextEnrichId,
              enrichByStock: {},
            },
          };
        }

        let nextId = ctx.state.nextEnrichId;
        const nextPages: PageRequest[] = [];

        for (const child of children) {
          nextQueries.set(String(nextId), child);
          nextPages.push(makeSimEnrichPage(nextId, child));
          nextId += 1;
        }

        return {
          next: nextPages,
          empty: { kind: "confirmed-empty" },
          state: {
            ...ctx.state,
            enrichQueries: Object.fromEntries(nextQueries),
            pendingEnrichB: remaining + nextPages.length,
            nextEnrichId: nextId,
          },
        };
      }

      const nextEnrich = new Map<string, SimEnrichRow>(Object.entries(ctx.state.enrichByStock));

      for (const e of rows) nextEnrich.set(e.stock, e);

      if (remaining > 0) {
        return {
          empty: { kind: "confirmed-empty" },
          state: {
            ...ctx.state,
            enrichQueries: Object.fromEntries(nextQueries),
            pendingEnrichB: remaining,
            enrichByStock: Object.fromEntries(nextEnrich),
          },
        };
      }

      const joined = AuthoritativeRosterJoin.join({
        yardCode: "yard-b",
        authoritativeRoster: ctx.state.rosterB.map((r) => ({
          stockNumber: r.stock,
          year: r.year,
          make: r.make,
          model: r.model,
          row: r,
        })),
        enrichmentList: [...nextEnrich.values()].map((e) => ({
          stockNumber: e.stock,
          vin: e.vin,
          year: e.year,
          make: e.make,
          model: e.model,
          enrichment: e,
        })),
        merge: (r, e) =>
          r.year !== e.year
            ? rosterEnrichmentConflict({ detail: `Year mismatch for ${r.stock}`, vin: e.vin })
            : e.vin === null
              ? rosterEnrichmentConflict({ detail: `Null VIN for ${r.stock}`, vin: null })
              : rosterEnrichmentAgreed({ ...r, vin: e.vin }),
      });

      return {
        cars: joined.agreed,
        enrichmentDiscrepancies: joined.discrepancies,
        empty: joined.agreed.length === 0 ? { kind: "confirmed-empty" } : undefined,
        state: {
          rosterB: [],
          enrichQueries: {},
          pendingEnrichB: 0,
          nextEnrichId: ctx.state.nextEnrichId,
          enrichByStock: {},
        },
      };
    }

    const cars = (payload.rows ?? []).map((row) => ({
      yardCode: page.yardCode ?? "yard-a",
      identityKey: row.stock,
      row,
    }));

    return {
      cars,
      claimedTotal:
        payload.claimedTotal !== undefined
          ? { scope: "slice", count: payload.claimedTotal }
          : undefined,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
    };
  },
  toVehicle: (row, yard) =>
    row.bad === true || row.vin === "N/A"
      ? VehicleResult.rejected("bad-row", row.vin !== "N/A" ? row.vin : undefined, {
          stockNumber: row.stock,
          partialVin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
        })
      : VehicleResult.accepted(makeVehicle(yard, row, "2026-12-01")),
};

class MultiNightSim {
  night = 0;
  nextVinCursor = 0;
  lotA: PlainCar[] = [];
  lotB: PlainCar[] = [];
  priorA: PlainCar[] = [];
  priorB: PlainCar[] = [];
  history: NightRecord[] = [];

  constructor() {
    this.reset();
  }

  private allocCar(yardCode: "yard-a" | "yard-b", model: string): PlainCar {
    const vin = VALID_VINS[this.nextVinCursor % VALID_VINS.length] ?? "1HGCM82633A100001";
    this.nextVinCursor += 1;

    return {
      vin,
      year: yardCode === "yard-b" ? 2016 + ((this.nextVinCursor - 1) % 6) : 2018,
      make: "Honda",
      model,
      stock: `S${String(this.nextVinCursor).padStart(4, "0")}`,
      yardCode,
      lastSeenNight: 0,
    };
  }

  reset(): void {
    this.night = 0;
    this.nextVinCursor = 0;
    this.lotA = [
      this.allocCar("yard-a", "Civic"),
      this.allocCar("yard-a", "Civic"),
      this.allocCar("yard-a", "Civic"),
      this.allocCar("yard-a", "Accord"),
      this.allocCar("yard-a", "Accord"),
      this.allocCar("yard-a", "Accord"),
      this.allocCar("yard-a", "Camry"),
      this.allocCar("yard-a", "Camry"),
    ];
    this.lotB = [
      this.allocCar("yard-b", "Civic"),
      this.allocCar("yard-b", "Civic"),
      this.allocCar("yard-b", "Civic"),
      this.allocCar("yard-b", "Accord"),
      this.allocCar("yard-b", "Accord"),
      this.allocCar("yard-b", "Accord"),
    ];
    this.priorA = this.lotA.map((c) => ({ ...c, lastSeenNight: 0 }));
    this.priorB = this.lotB.map((c) => ({ ...c, lastSeenNight: 0 }));
    this.history = [];
  }

  mutateLot(change: LotChange): void {
    const used = new Set(
      [...this.lotA, ...this.lotB, ...this.priorA, ...this.priorB].map((c) => c.vin),
    );

    const fresh = (yardCode: "yard-a" | "yard-b", model: string): PlainCar | null => {
      for (let i = 0; i < VALID_VINS.length; i += 1) {
        const vin = VALID_VINS[(this.nextVinCursor + i) % VALID_VINS.length];

        if (vin !== undefined && !used.has(vin)) {
          this.nextVinCursor += i + 1;

          return {
            vin,
            year: yardCode === "yard-b" ? 2016 + ((this.nextVinCursor - 1) % 8) : 2019,
            make: "Honda",
            model,
            stock: `S${String(this.nextVinCursor).padStart(4, "0")}`,
            yardCode,
            lastSeenNight: this.night,
          };
        }
      }

      return null;
    };

    if (change === "arrive_a") {
      const car = fresh("yard-a", "Civic");

      if (car !== null) this.lotA.push(car);
    } else if (change === "leave_a") {
      const idx = this.lotA.findIndex((c) => c.model === "Civic");

      if (idx >= 0 && this.lotA.filter((c) => c.model === "Civic").length > 2)
        this.lotA.splice(idx, 1);
    } else if (change === "sell_out_camry") {
      this.lotA = this.lotA.filter((c) => c.model !== "Camry");
    } else if (change === "arrive_b") {
      const car = fresh("yard-b", "Civic");

      if (car !== null) this.lotB.push(car);
    } else if (change === "leave_b" && this.lotB.length > 4) {
      this.lotB.pop();
    }
  }

  async runNight(fault: FaultKind, crashMidCrawl: boolean): Promise<void> {
    this.night += 1;
    const night = this.night;
    const day = DAYS[Math.min(DAYS.length - 1, night - 1)] ?? "2026-12-01";
    const partStore = createInMemoryPartStore();

    const recurringBad: SimRow = {
      vin: "N/A",
      year: 2015,
      make: "Honda",
      model: "Civic",
      stock: "BAD-RECUR",
      bad: true,
    };

    const byModelA = new Map<string, PlainCar[]>();

    for (const c of this.lotA) byModelA.set(c.model, [...(byModelA.get(c.model) ?? []), c]);

    const activeModels = MODELS_A.filter((m) => (byModelA.get(m)?.length ?? 0) > 0);
    const camrySoldOut = !activeModels.includes("Camry");
    const servedVinsA: string[] = [];
    const servedVinsB: string[] = [];
    const rosterConfirmedVinsB: string[] = [];
    const expectedKeptA = new Set<string>();
    const expectedKeptB = new Set<string>();
    const departedTarget = this.priorA.find((p) => !this.lotA.some((c) => c.vin === p.vin));
    const priorCivic = this.priorA.filter((p) => p.model === "Civic");
    const priorAccord = this.priorA.filter((p) => p.model === "Accord");

    if (fault === "slice_404" && activeModels.includes("Civic"))
      for (const p of priorCivic) expectedKeptA.add(p.vin);
    else if (fault === "slice_stale_hit_no_age" && activeModels.includes("Accord"))
      for (const p of priorAccord) expectedKeptA.add(p.vin);
    else if (fault === "slice_short_one" && activeModels.includes("Civic")) {
      const civicLot = byModelA.get("Civic") ?? [];
      const omitted = civicLot[civicLot.length - 1];

      for (const p of priorCivic.filter((c) => !this.lotA.some((l) => l.vin === c.vin)))
        expectedKeptA.add(p.vin);

      if (omitted !== undefined && this.priorA.some((p) => p.vin === omitted.vin))
        expectedKeptA.add(omitted.vin);
    } else if (
      (fault === "bad_row_exact_stock" || fault === "bad_row_exact_vin") &&
      departedTarget !== undefined
    ) {
      expectedKeptA.add(departedTarget.vin);
    }

    const rosterBRows: SimRow[] = this.lotB.map((c) => ({
      vin: c.vin,
      year: c.year,
      make: c.make,
      model: c.model,
      stock: c.stock,
    }));

    const enrichBRows: {
      readonly stock: string;
      readonly vin: string | null;
      readonly year: number;
      readonly make: string;
      readonly model: string;
    }[] = this.lotB.map((c) => ({
      stock: c.stock,
      vin: c.vin,
      year: c.year,
      make: c.make,
      model: c.model,
    }));

    if (fault === "join_lag_and_conflict" && this.lotB.length >= 4) {
      const c0 = this.lotB[0];

      if (c0 !== undefined && this.priorB.some((p) => p.vin === c0.vin)) {
        enrichBRows.splice(0, 1);
        rosterConfirmedVinsB.push(c0.vin);
      }

      const c1 = this.lotB[1];

      if (c1 !== undefined && this.priorB.some((p) => p.vin === c1.vin)) {
        const idx = enrichBRows.findIndex((e) => e.stock === c1.stock);

        if (idx >= 0 && enrichBRows[idx] !== undefined) {
          enrichBRows[idx] = { ...enrichBRows[idx], year: c1.year + 1 };
          expectedKeptB.add(c1.vin);
        }
      }

      enrichBRows.push({
        stock: "API-ONLY-99",
        vin: "3FA6P0H71DR400004",
        year: 2016,
        make: "Ford",
        model: "Fusion",
      });
    }

    let crossYardVin: string | null = null;
    let movedFromA: PlainCar | null = null;
    let extraCivicRowA: SimRow | null = null;

    if (fault === "cross_yard_seen_beats_kept") {
      movedFromA = this.priorA.find((p) => p.model === "Civic") ?? null;

      if (movedFromA !== null) {
        crossYardVin = movedFromA.vin;
        const movedStock = `MOVED-B-${night}`;

        rosterBRows.push({
          vin: movedFromA.vin,
          year: movedFromA.year,
          make: movedFromA.make,
          model: movedFromA.model,
          stock: movedStock,
        });
        enrichBRows.push({
          stock: movedStock,
          vin: movedFromA.vin,
          year: movedFromA.year,
          make: movedFromA.make,
          model: movedFromA.model,
        });
      }
    } else if (fault === "cross_yard_seen_both_prior_b") {
      const sharedFromB =
        this.lotB.find(
          (c) =>
            this.priorB.some((p) => p.vin === c.vin) && !this.priorA.some((p) => p.vin === c.vin),
        ) ?? null;

      if (sharedFromB !== null) {
        crossYardVin = sharedFromB.vin;
        extraCivicRowA = {
          vin: sharedFromB.vin,
          year: sharedFromB.year,
          make: sharedFromB.make,
          model: "Civic",
          stock: `DUP-A-${night}`,
        };
      }
    } else if (fault === "cross_yard_seen_both_tie_first") {
      const freshVin = `1HGCM82633A20${String(night).padStart(4, "0")}`;
      crossYardVin = freshVin;
      extraCivicRowA = {
        vin: freshVin,
        year: 2020,
        make: "Honda",
        model: "Civic",
        stock: `TIE-A-${night}`,
      };
      rosterBRows.push({
        vin: freshVin,
        year: 2020,
        make: "Honda",
        model: "Civic",
        stock: `TIE-B-${night}`,
      });
      enrichBRows.push({
        stock: `TIE-B-${night}`,
        vin: freshVin,
        year: 2020,
        make: "Honda",
        model: "Civic",
      });
    }

    if (fault === "truncating_search_split" && this.lotB[0] !== undefined) {
      const targetYear = this.lotB[0].year;

      for (let i = 0; i < SIM_SILENT_CAP; i += 1) {
        enrichBRows.push({
          stock: `CAP-SPLIT-${i}`,
          vin: `3FA6P0H71DR45000${i}`,
          year: targetYear,
          make: "Ford",
          model: `FillerModel${i}`,
        });
      }
    }

    if (fault === "truncating_search_leaf_cap" && this.lotB[0] !== undefined) {
      const targetYear = this.lotB[0].year;
      const targetModel = this.lotB[0].model;

      for (let i = 0; i < SIM_SILENT_CAP; i += 1) {
        enrichBRows.push({
          stock: `CAP-LEAF-${i}`,
          vin: `3FA6P0H71DR46000${i}`,
          year: targetYear,
          make: "Honda",
          model: targetModel,
        });
      }
    }

    let truncatingCapHits = 0;

    const fetchImpl = async (input: string | URL): Promise<Response> => {
      const url = input instanceof URL ? input.href : input;

      if (url === "https://sim.example/a/menu") {
        const models = activeModels.map((m) => {
          const civicFiltered =
            m === "Civic" && movedFromA !== null
              ? (byModelA.get(m) ?? []).filter((c) => c.vin !== movedFromA?.vin).length
              : (byModelA.get(m)?.length ?? 0);

          const base = civicFiltered + (m === "Civic" ? 1 : 0);

          const extra =
            m === "Civic" &&
            (((fault === "bad_row_exact_stock" || fault === "bad_row_exact_vin") &&
              departedTarget !== undefined) ||
              extraCivicRowA !== null)
              ? 1
              : 0;

          const count =
            fault === "slice_404" && m === "Civic"
              ? priorCivic.length
              : fault === "slice_stale_hit_no_age" && m === "Accord"
                ? priorAccord.length
                : base + extra;

          return { model: m, count };
        });

        return new Response(JSON.stringify({ models }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.startsWith("https://sim.example/a/model/")) {
        const modelKey = url.slice("https://sim.example/a/model/".length);
        const modelName = MODELS_A.find((m) => m.toLowerCase() === modelKey) ?? "Civic";

        if (fault === "slice_404" && modelName === "Civic")
          return new Response("not found", { status: 404 });

        if (fault === "slice_stale_hit_no_age" && modelName === "Accord") {
          return new Response(JSON.stringify({ rows: [] }), {
            status: 200,
            headers: { "content-type": "application/json", "cf-cache-status": "HIT" },
          });
        }

        const cars =
          modelName === "Civic" && movedFromA !== null
            ? (byModelA.get(modelName) ?? []).filter((c) => c.vin !== movedFromA?.vin)
            : [...(byModelA.get(modelName) ?? [])];

        if (fault === "slice_short_one" && modelName === "Civic" && cars.length > 1) cars.pop();

        const rows: SimRow[] = cars.map((c) => {
          servedVinsA.push(c.vin);

          return { vin: c.vin, year: c.year, make: c.make, model: c.model, stock: c.stock };
        });

        if (modelName === "Civic") {
          if (extraCivicRowA !== null) {
            servedVinsA.push(extraCivicRowA.vin);
            rows.push(extraCivicRowA);
          }

          if (movedFromA !== null) {
            rows.push({
              vin: movedFromA.vin,
              year: movedFromA.year,
              make: movedFromA.make,
              model: movedFromA.model,
              stock: "BAD-MOVED",
              bad: true,
            });
          } else {
            rows.push(recurringBad);
          }

          if (fault === "bad_row_exact_stock" && departedTarget !== undefined) {
            rows.push({
              vin: "N/A",
              year: 2018,
              make: "Honda",
              model: "Civic",
              stock: departedTarget.stock,
              bad: true,
            });
          } else if (fault === "bad_row_exact_vin" && departedTarget !== undefined) {
            rows.push({
              vin: departedTarget.vin,
              year: 2018,
              make: "Honda",
              model: "Civic",
              stock: "BAD-VIN-MATCH",
              bad: true,
            });
          }
        }

        const claimedTotal =
          fault === "stated_total_way_off" && modelName === "Civic"
            ? rows.length + 10
            : fault === "slice_short_one" && modelName === "Civic"
              ? rows.length + 1
              : rows.length;

        return new Response(JSON.stringify({ rows, claimedTotal }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === "https://sim.example/b/roster") {
        return new Response(JSON.stringify({ roster: rosterBRows }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.startsWith("https://sim.example/b/enrichment")) {
        const parsed = new URL(url);
        const ymin = Number(parsed.searchParams.get("ymin") ?? String(SIM_YEAR_MIN));
        const ymax = Number(parsed.searchParams.get("ymax") ?? String(SIM_YEAR_MAX));
        const model = parsed.searchParams.get("model");

        const matched = enrichBRows.filter(
          (e) => e.year >= ymin && e.year <= ymax && (model === null || e.model === model),
        );

        const enforceCap =
          fault === "truncating_search_split" || fault === "truncating_search_leaf_cap";

        const capped = enforceCap && matched.length >= SIM_SILENT_CAP;

        if (capped) truncatingCapHits += 1;

        const out = capped ? matched.slice(0, SIM_SILENT_CAP) : matched;

        if (!capped) {
          for (const e of out) {
            if (e.vin !== null && rosterBRows.some((r) => r.stock === e.stock && r.year === e.year))
              servedVinsB.push(e.vin);
          }
        }

        return new Response(JSON.stringify({ enrichment: out }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response("missing", { status: 404 });
    };

    const transports = {
      adapters: new Map([["http" as const, createHttpTransportAdapter(fetchImpl)]]),
    };

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([
        ["yard-a", this.priorA.length],
        ["yard-b", this.priorB.length],
      ]),
      priorVehiclesByYard: new Map([
        ["yard-a", this.priorA.map((c) => makeVehicle(YARD_A, c, day))],
        ["yard-b", this.priorB.map((c) => makeVehicle(YARD_B, c, day))],
      ]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let clockMs = Date.parse(`${day}T06:00:00.000Z`);
    let chunksUsed = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    while (chunksUsed < 25) {
      const resumeCursor: EngineCursorEnvelope | null =
        cursor === null ? null : crashMidCrawl ? structuredClone(cursor) : cursor;

      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: SIM_SOURCE,
          day,
          runId: `night-${night}`,
          cursor: resumeCursor,
          partStore,
          transports,
          priorState,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      chunksUsed += 1;

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      finalOutcome = out;
      break;
    }

    if (finalOutcome === null) throw new Error("Run did not terminate within 25 chunks.");

    const allPublished = ChunkRunOutcome.$is("Complete")(finalOutcome)
      ? (
          await Promise.all(
            finalOutcome.vehicleParts.map((ref) =>
              Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref)),
            ),
          )
        ).flat()
      : [];

    const outcomes =
      ChunkRunOutcome.$is("Complete")(finalOutcome) || ChunkRunOutcome.$is("Failed")(finalOutcome)
        ? finalOutcome.outcomes
        : [];

    const findOutcome = (code: string) =>
      outcomes.find(
        (o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === code,
      );

    const outA = findOutcome("yard-a");
    const outB = findOutcome("yard-b");

    const yardAEntries = allPublished.filter((e) => e.vehicle.locationCode === "yard-a");
    const yardBEntries = allPublished.filter((e) => e.vehicle.locationCode === "yard-b");
    const yardAPublished = yardAEntries.map((e) => e.vehicle.vin);
    const yardBPublished = yardBEntries.map((e) => e.vehicle.vin);

    const yardAKept =
      outA !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outA)
        ? outA.keptVehicles.map((k) => k.vin)
        : [];

    const yardBKept =
      outB !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outB)
        ? outB.keptVehicles.map((k) => k.vin)
        : [];

    let keptDatesPreserved = true;

    const applyPublisher = (
      yardCode: "yard-a" | "yard-b",
      prior: readonly PlainCar[],
      pubEntries: readonly StagedVehicleEntry[],
      keptVins: readonly string[],
      lot: readonly PlainCar[],
    ) => {
      const priorByVin = new Map(prior.map((c) => [c.vin, c]));
      const lotByVin = new Map(lot.map((c) => [c.vin, c]));
      const next: PlainCar[] = [];

      for (const entry of pubEntries) {
        const v = entry.vehicle;
        const base = lotByVin.get(v.vin) ?? priorByVin.get(v.vin);

        next.push(
          base !== undefined
            ? { ...base, yardCode, lastSeenNight: night }
            : {
                vin: v.vin,
                year: v.year,
                make: v.make,
                model: v.model,
                stock: v.stockNumber ?? entry.identityKey,
                yardCode,
                lastSeenNight: night,
              },
        );
      }

      for (const vin of keptVins) {
        const prev = priorByVin.get(vin);

        if (prev !== undefined) {
          if (prev.lastSeenNight >= night) keptDatesPreserved = false;
          next.push(prev);
        }
      }

      return next;
    };

    if (outA !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outA)) {
      this.priorA = applyPublisher("yard-a", this.priorA, yardAEntries, yardAKept, this.lotA);
    }

    if (outB !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outB)) {
      this.priorB = applyPublisher("yard-b", this.priorB, yardBEntries, yardBKept, this.lotB);
    }

    const warnings =
      ChunkRunOutcome.$is("Complete")(finalOutcome) || ChunkRunOutcome.$is("Failed")(finalOutcome)
        ? finalOutcome.diagnostics.warnings
        : [];

    this.history.push({
      night,
      fault,
      crashMidCrawl,
      camrySoldOut,
      hadDepartedWithRecurringBadRow: departedTarget !== undefined,
      chunksUsed,
      yardAStatus: outA === undefined ? "missing" : outA._tag,
      yardBStatus: outB === undefined ? "missing" : outB._tag,
      yardAPublished,
      yardBPublished,
      yardAKept,
      yardBKept,
      servedVinsA: [...new Set(servedVinsA)],
      servedVinsB: [...new Set(servedVinsB)],
      rosterConfirmedVinsB,
      expectedKeptA: [...expectedKeptA],
      expectedKeptB: [...expectedKeptB],
      keptDatesPreserved,
      crossYardVin,
      warnings,
      truncatingCapHits,
    });
  }
}

interface Snap {
  readonly nights: number;
  readonly latest: NightRecord | null;
}

const simHost = host<MultiNightSim, Act, string, Snap>({
  open: () => new MultiNightSim(),
  act: async (h, action) => {
    if (action.op === "mutate_lot") {
      h.mutateLot(action.change);

      return `mutate:${action.change}`;
    }

    await h.runNight(action.fault, action.crashMidCrawl);

    return `night:${h.night}:${action.fault}:${action.crashMidCrawl ? "crash" : "steady"}`;
  },
  observe: (h): Snap => ({ nights: h.night, latest: h.history[h.history.length - 1] ?? null }),
});

export default test<Act, { actions: number }, { engine: typeof simHost }>({
  id: "crawler-engine-time-decides",
  maxSteps: 14,
  hosts: { engine: simHost },
  state: () => ({ actions: 0 }),
  cover: {
    "six-nights-completed": 10,
    "sold-out-model-accepted-night-4-plus": 5,
    "recurring-bad-row-accepted": 5,
    "part-not-read-kept": 5,
    "bad-row-exact-match-kept": 5,
    "asymmetric-join-accepted": 5,
    "crash-resume-completed": 10,
    "cross-yard-seen-beats-kept": 3,
    "cross-yard-prior-owner-resolved": 3,
    "cross-yard-first-yard-resolved": 3,
    "truncating-search-split-accepted": 5,
    "truncating-search-leaf-cap-held": 3,
  },

  choices(w): Choice<Act>[] {
    const nights = w.snapshots.engine.nights;
    const list: Choice<Act>[] = [];

    if (nights + (14 - w.step) > 6) {
      list.push(
        choice<Act>({ op: "mutate_lot", change: "arrive_a" }, 2),
        choice<Act>({ op: "mutate_lot", change: "leave_a" }, 3),
        choice<Act>({ op: "mutate_lot", change: "sell_out_camry" }, 4),
        choice<Act>({ op: "mutate_lot", change: "arrive_b" }, 2),
        choice<Act>({ op: "mutate_lot", change: "leave_b" }, 2),
      );
    }

    list.push(
      choice<Act>({ op: "run_night", fault: "none", crashMidCrawl: false }, 8),
      choice<Act>({ op: "run_night", fault: "none", crashMidCrawl: true }, 6),
      choice<Act>({ op: "run_night", fault: "slice_404", crashMidCrawl: false }, 3),
      choice<Act>({ op: "run_night", fault: "slice_stale_hit_no_age", crashMidCrawl: true }, 3),
      choice<Act>({ op: "run_night", fault: "slice_short_one", crashMidCrawl: false }, 3),
      choice<Act>({ op: "run_night", fault: "bad_row_exact_stock", crashMidCrawl: false }, 3),
      choice<Act>({ op: "run_night", fault: "bad_row_exact_vin", crashMidCrawl: true }, 3),
      choice<Act>({ op: "run_night", fault: "join_lag_and_conflict", crashMidCrawl: false }, 4),
      choice<Act>(
        { op: "run_night", fault: "cross_yard_seen_beats_kept", crashMidCrawl: false },
        3,
      ),
      choice<Act>(
        { op: "run_night", fault: "cross_yard_seen_both_prior_b", crashMidCrawl: false },
        3,
      ),
      choice<Act>(
        { op: "run_night", fault: "cross_yard_seen_both_tie_first", crashMidCrawl: false },
        3,
      ),
      choice<Act>({ op: "run_night", fault: "stated_total_way_off", crashMidCrawl: false }, 2),
      choice<Act>({ op: "run_night", fault: "truncating_search_split", crashMidCrawl: true }, 4),
      choice<Act>(
        { op: "run_night", fault: "truncating_search_leaf_cap", crashMidCrawl: false },
        3,
      ),
    );

    return list;
  },

  act(w, a) {
    w.state.actions += 1;
    w.hosts.engine.send(a);
  },

  check(w) {
    const snap = w.snapshots.engine;
    const r = snap.latest;

    if (snap.nights >= 6) w.collect("six-nights-completed");

    if (r === null) return;

    assert(
      r.chunksUsed <= 25,
      "inv5-bounded-termination",
      `Night ${r.night} used ${r.chunksUsed} chunks.`,
    );

    const setA = new Set(r.yardAPublished);
    const setB = new Set(r.yardBPublished);
    assert(
      setA.size === r.yardAPublished.length,
      "inv1-unique-vin-yard-a",
      "Duplicate published VIN in yard-a.",
    );
    assert(
      setB.size === r.yardBPublished.length,
      "inv1-unique-vin-yard-b",
      "Duplicate published VIN in yard-b.",
    );

    const keptSetA = new Set(r.yardAKept);
    const keptSetB = new Set(r.yardBKept);

    for (const v of [...setA, ...keptSetA]) {
      assert(
        !setB.has(v) && !keptSetB.has(v),
        "inv1-no-cross-yard-vin",
        `Cross-yard VIN ${v} on night ${r.night}.`,
      );
    }

    for (const v of [...setA, ...setB]) {
      assert(
        v.length === 17 && v !== "N/A",
        "inv1-valid-canonical-vin",
        `Invalid published VIN "${v}".`,
      );
    }

    assert(
      r.keptDatesPreserved,
      "inv2-kept-dates-preserved",
      `Kept car lost old date on night ${r.night}.`,
    );

    for (const v of keptSetA)
      assert(!setA.has(v), "inv2-kept-disjoint-a", `Kept VIN ${v} also published in yard-a.`);

    for (const v of keptSetB)
      assert(!setB.has(v), "inv2-kept-disjoint-b", `Kept VIN ${v} also published in yard-b.`);

    if (r.yardAStatus === "AcceptedYard") {
      for (const exp of r.expectedKeptA)
        assert(keptSetA.has(exp), "inv2-expected-kept-a", `Missing kept VIN ${exp} on ${r.fault}.`);

      const allowedPubA = new Set(r.servedVinsA);
      const allowedKeptA = new Set(r.expectedKeptA);

      for (const v of setA)
        assert(
          allowedPubA.has(v),
          "inv3-only-served-pub-a",
          `Unserved VIN ${v} published in yard-a.`,
        );

      for (const v of keptSetA)
        assert(
          allowedKeptA.has(v),
          "inv3-only-expected-kept-a",
          `Unexpected kept VIN ${v} on ${r.fault}.`,
        );
    }

    if (r.yardBStatus === "AcceptedYard") {
      for (const exp of r.expectedKeptB)
        assert(keptSetB.has(exp), "inv2-expected-kept-b", `Missing kept VIN ${exp} on ${r.fault}.`);

      const allowedPubB = new Set([...r.servedVinsB, ...r.rosterConfirmedVinsB]);
      const allowedKeptB = new Set(r.expectedKeptB);

      for (const v of setB)
        assert(
          allowedPubB.has(v),
          "inv3-only-served-pub-b",
          `Unserved VIN ${v} published in yard-b.`,
        );

      for (const v of keptSetB)
        assert(
          allowedKeptB.has(v),
          "inv3-only-expected-kept-b",
          `Unexpected kept VIN ${v} on ${r.fault}.`,
        );
    }

    if (r.fault === "none") {
      assert(
        r.yardAStatus === "AcceptedYard" && r.yardBStatus === "AcceptedYard",
        "inv4-healthy-accepted-every-night",
        `Healthy night ${r.night} held a=${r.yardAStatus} b=${r.yardBStatus}.`,
      );
      assert(
        r.yardAKept.length === 0 && r.yardBKept.length === 0,
        "inv3-healthy-zero-false-kept",
        `Healthy night ${r.night} falsely kept cars.`,
      );
    }

    const crossVin = r.crossYardVin;

    if (r.fault === "cross_yard_seen_beats_kept" && crossVin !== null) {
      assert(
        r.yardAStatus === "AcceptedYard" && r.yardBStatus === "AcceptedYard",
        "inv1-cross-yard-seen-beats-kept-not-held",
        `Cross-yard seen-beats-kept held yard(s): a=${r.yardAStatus} b=${r.yardBStatus}.`,
      );
      assert(
        setB.has(crossVin) && !setA.has(crossVin) && !keptSetA.has(crossVin),
        "inv1-cross-yard-seen-beats-kept",
        `Seen VIN ${crossVin} was not published in yard-b and dropped from yard-a kept.`,
      );
      w.collect("cross-yard-seen-beats-kept");
    }

    if (r.fault === "cross_yard_seen_both_prior_b" && crossVin !== null) {
      assert(
        r.yardAStatus === "AcceptedYard" && r.yardBStatus === "AcceptedYard",
        "inv1-cross-yard-prior-owner-not-held",
        `Cross-yard prior-owner held yard(s): a=${r.yardAStatus} b=${r.yardBStatus}.`,
      );
      assert(
        setB.has(crossVin) && !setA.has(crossVin),
        "inv1-cross-yard-prior-owner-wins",
        `Prior owner yard-b did not win cross-yard VIN ${crossVin}.`,
      );
      assert(
        r.warnings.some((msg) => msg.includes(crossVin)),
        "inv1-cross-yard-prior-owner-noted",
        `Missing diagnostic note for cross-yard VIN ${crossVin}.`,
      );
      w.collect("cross-yard-prior-owner-resolved");
    }

    if (r.fault === "cross_yard_seen_both_tie_first" && crossVin !== null) {
      assert(
        r.yardAStatus === "AcceptedYard" && r.yardBStatus === "AcceptedYard",
        "inv1-cross-yard-first-yard-not-held",
        `Cross-yard first-yard tie-break held yard(s): a=${r.yardAStatus} b=${r.yardBStatus}.`,
      );
      assert(
        setA.has(crossVin) && !setB.has(crossVin),
        "inv1-cross-yard-first-yard-wins",
        `First yard yard-a did not win cross-yard tie VIN ${crossVin}.`,
      );
      assert(
        r.warnings.some((msg) => msg.includes(crossVin)),
        "inv1-cross-yard-first-yard-noted",
        `Missing diagnostic note for cross-yard VIN ${crossVin}.`,
      );
      w.collect("cross-yard-first-yard-resolved");
    }

    if (
      r.night >= 4 &&
      r.fault === "none" &&
      r.camrySoldOut &&
      r.yardAStatus === "AcceptedYard" &&
      r.yardAKept.length === 0
    ) {
      w.collect("sold-out-model-accepted-night-4-plus");
    }

    if (
      r.fault === "none" &&
      r.hadDepartedWithRecurringBadRow &&
      r.yardAStatus === "AcceptedYard" &&
      r.yardAKept.length === 0
    ) {
      w.collect("recurring-bad-row-accepted");
    }

    if (
      (r.fault === "slice_404" ||
        r.fault === "slice_stale_hit_no_age" ||
        r.fault === "slice_short_one") &&
      r.yardAStatus === "AcceptedYard" &&
      r.yardAKept.length > 0
    ) {
      w.collect("part-not-read-kept");
    }

    if (
      (r.fault === "bad_row_exact_stock" || r.fault === "bad_row_exact_vin") &&
      r.yardAStatus === "AcceptedYard" &&
      r.yardAKept.length === 1
    ) {
      w.collect("bad-row-exact-match-kept");
    }

    if (
      r.fault === "join_lag_and_conflict" &&
      r.yardBStatus === "AcceptedYard" &&
      r.yardBKept.length > 0
    ) {
      w.collect("asymmetric-join-accepted");
    }

    if (r.fault === "truncating_search_split") {
      assert(
        r.truncatingCapHits > 0,
        "inv6-truncating-search-triggered-cap",
        `Expected truncating_search_split to hit silent cap on night ${r.night}.`,
      );
      assert(
        r.yardBStatus === "AcceptedYard",
        "inv6-truncating-search-split-recovers",
        `Truncating search split held yard-b (${r.yardBStatus}) on night ${r.night}.`,
      );
      assert(
        r.yardBPublished.length === r.servedVinsB.length && r.yardBKept.length === 0,
        "inv6-truncating-search-zero-dropped",
        `Truncating search split dropped cars on night ${r.night}: pub=${r.yardBPublished.length} vs served=${r.servedVinsB.length}.`,
      );
      w.collect("truncating-search-split-accepted");
    }

    if (r.fault === "truncating_search_leaf_cap") {
      assert(
        r.truncatingCapHits > 0,
        "inv6-truncating-leaf-triggered-cap",
        `Expected truncating_search_leaf_cap to hit silent cap on night ${r.night}.`,
      );
      assert(
        r.yardBStatus === "KeptYard" && r.yardBPublished.length === 0,
        "inv6-truncating-leaf-fails-closed",
        `Truncating leaf cap admitted partial yard-b data on night ${r.night}.`,
      );
      assert(
        r.yardAStatus === "AcceptedYard",
        "inv6-truncating-leaf-isolates-yard",
        `Truncating leaf cap on yard-b broke yard-a (${r.yardAStatus}) on night ${r.night}.`,
      );
      w.collect("truncating-search-leaf-cap-held");
    }

    if (r.crashMidCrawl && r.yardAStatus === "AcceptedYard") w.collect("crash-resume-completed");
  },
});
