import { BIGD_MINIMUM_INVENTORY } from "./bigd-yard-metadata";
import { HARRYS_MINIMUM } from "./harrys-yard-metadata";
import { BUDGET_MINIMUM } from "./budget-yard-metadata";
import { IPULLUPULLCA_MINIMUM } from "./ipullupullca-yard-metadata";
import { STANDARDUPIC_MINIMUM } from "./standardupic-yard-metadata";
import { WELLER_MINIMUM } from "./weller-yard-metadata";
import { PICKNPULLSA_MINIMUM } from "./picknpullsa-yard-metadata";
import { ROUTE34_MINIMUM } from "./route34-yard-metadata";
import { CFPICKANDPAY_MINIMUM } from "./cfpickandpay-yard-metadata";
import { JANDJ_MINIMUM } from "./jandj-yard-metadata";
import { EWEPULLET_MINIMUM } from "./ewepullet-yard-metadata";
import { LUCKYSELFSERVE_MINIMUM } from "./luckyselfserve-yard-metadata";
import { LOMOCA_MINIMUM } from "./lomoca-yard-metadata";
import { JACKSUSED_MINIMUM } from "./jacksused-yard-metadata";
import { ACEPICKAPART_MINIMUM } from "./acepickapart-yard-metadata";
import { URGIIS_MINIMUM_INVENTORY } from "./urgiis-configuration";
import { VANDERHAAGS_MINIMUM } from "./vanderhaags-yards";
import type { IngestionSource } from "~/lib/ingestion-source";
import type { CanonicalVehicle } from "./types";

const MINIMUM_UNIQUE_INVENTORY: Record<IngestionSource, number> = {
  row52: 10_000,
  pyp: 5_000,
  autorecycler: 100,
  pullapart: 5_000,
  upullitne: 500,
  upullitdavie: 250,
  gopullit: 500,
  pullnsave: 5_000,
  tearapart: 500,
  wrenchapart: 9_000,
  upullrparts: 2_000,
  ipullupull: 3_000,
  upullitwa: 1_500,
  partsgalore: 500,
  rtp: 1_000,
  nvpap: 1_092,
  pontiac: 435,
  // Native inline table: 130 complete of 141 rows on 2026-11-11.
  aero: 43,
  // Sum of physical-yard floors from the complete native donor census.
  vanderhaags: VANDERHAAGS_MINIMUM,
  // Three native yards: 2,111 field-complete donors on 2026-11-11.
  chesterfield: 703,
  // Two native Utah XML/PHP catalogs: 1,727 complete donors on 2026-11-12.
  utpap: 575,
  // Complete native catalogs audited under the existing required-field contract.
  tritown: 156,
  whitebradstreet: 127,
  // Muncie/Liberty 763 plus Tulsa 1,064 accepted donors.
  midway: 609,
  rightway: 181,
  ddauto: 22,
  rivervalley: 517,
  fenix: 1_531,
  importapart: 25,
  bigtruckpage: 16,
  // Complete native parting-out catalog: one active donor on 2026-11-13.
  speedys: 1,
  // Complete native Lithonia U-Pull report: 624 unique donors on 2026-11-15 UTC.
  sandw: 208,
  denton: 765,
  // Complete native make/model census: 976 accepted of 1,064 cards.
  scotts: 325,
  // Complete native model/arrivals union: 2,158 accepted donors.
  oem: 719,
  // Complete dual-sort native catalog: 579 accepted of 587 items.
  dutchers: 193,
  // Complete native widget census: 693 accepted of 703 lots.
  alsauto: 231,
  // Complete native inline report: 661 accepted of 680 rows.
  chasencars: 220,
  // Complete native catalog: 5,760 unique donors, 63 rejects, two duplicates.
  weberbrothers: 1_920,
  hawaiiparts: 14,
  modernmuscle: 115,
  carsandparts: 25,
  spartan: 323,
  oemgarage: 79,
  hagerman: 1,
  kandr: 16,
  // Complete native NN38 model graph: 3,649 accepted among 4,016 rows.
  jimsimport: 1_216,
  // Complete native census: 2,531 accepted, nine rejects, 19 inactive exclusions.
  lonestarimports: 843,
  // Complete 43-donor native catalog and details: 41 accepted, two rejects.
  alshned: 13,
  // 72 complete Hollander Stores yards, 90,928 accepted donors.
  hollanderstores: 30_288,
  // Complete C&S native store: 59 accepted of 64 items.
  cstruck: 19,
  // Six complete HTP supplier stores, with per-supplier quality floors.
  heavytruckparts: 277,
  // Complete 45-make, 482-model census: 2,507 accepted, 86 rejects, 778 exclusions.
  allied: 835,
  urgiis: URGIIS_MINIMUM_INVENTORY,
  byot: 1_775,
  vinplus: 2_498,
  beavers: 92,
  indianriver: 349,
  harrys: HARRYS_MINIMUM,
  budget: BUDGET_MINIMUM,
  ipullupullca: IPULLUPULLCA_MINIMUM,
  standardupic: STANDARDUPIC_MINIMUM,
  weller: WELLER_MINIMUM,
  picknpullsa: PICKNPULLSA_MINIMUM,
  route34: ROUTE34_MINIMUM,
  cfpickandpay: CFPICKANDPAY_MINIMUM,
  jandj: JANDJ_MINIMUM,
  ewepullet: EWEPULLET_MINIMUM,
  luckyselfserve: LUCKYSELFSERVE_MINIMUM,
  lomoca: LOMOCA_MINIMUM,
  jacksused: JACKSUSED_MINIMUM,
  acepickapart: ACEPICKAPART_MINIMUM,
  army: 77,
  bigd: BIGD_MINIMUM_INVENTORY,
  // Fresh complete inline census: 535 accepted of 568 stocks.
  idipull: 178,
  pullsavewa: 688,
  littleton: 359,
  michigantruck: 57,
  joliet: 464,
  alln1: 364,
  grandpajohns: 212,
  // Texarkana 540, Longview 843 and Reno 545 accepted donors.
  pickers: 642,
  pipes: 178,
  uwrench: 373,
  millerstown: 362,
  // Two complete native Virginia catalogs: 7,422 unique donors on 2026-11-12.
  pickapartva: 2_474,
  // Complete native Parts Vehicles census: 24 unique donors on 2026-11-12.
  mccauley: 8,
  // Complete Pittsburgh native census: 25 unique donors on 2026-11-12.
  rustyhook: 8,
  // Complete finite native model/arrival union: 2,326 unique donors.
  aviation: 775,
  // Complete finite native model/arrival union: 1,063 unique donors.
  chaz: 354,
  // Complete six-page native catalog: 171 unique donors.
  citymotors: 57,
  // Complete eight-page native catalog: 183 unique donors.
  awap: 61,
  // Complete native roster and primary details: 177 unique donors.
  clearsalvage: 59,
  // Complete finite native model/arrival union: 1,222 unique donors.
  aplus: 407,
  // Complete finite native model census: 5,957 unique donors.
  central: 1_985,
  northwest: 2_229,
  // Complete finite native vehicle-tab census: 1,254 unique donors.
  coutu: 418,
  // Complete finite native roster: 38 unique donors.
  kodak: 12,
  // Complete native donor article census: 973 unique donors.
  six03: 324,
  // Complete native census: 286 active donors, one explicitly sold vehicle.
  rohner: 95,
  // Complete saved 468-model census: 5,930 clean candidates before arrivals union.
  pratt: 1_977,
  // Complete native four-page catalog:69 Heyworth and2 Armington donors.
  cars4parts: 24,
  // Complete full inventory with its secondary view checked:1,415 donors.
  meeks: 471,
  // Complete native union: 1,807 active donors, 11 rejects, 209 inactive.
  brandywine: 602,
  // Complete five-page Corinne census: 103 donors, one reject, two sale exclusions.
  rmmdtp: 34,
  // Complete 630-model native graph and arrivals union, qualified locally only.
  calton: 4_183,
};

const MINIMUM_PREVIOUS_RUN_RATIO = 0.5;
const MAXIMUM_DUPLICATE_RATIO = 0.25;
const MAXIMUM_REJECTION_RATIO = 0.1;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How old a source's newest vehicle may be before its feed counts as frozen. */
export type InventoryAgeLimit =
  | { kind: "days"; days: number }
  | { kind: "unchecked" };

// A typical yard adds cars every week. A feed whose newest car is older than
// this has stopped updating even if it still answers, so its snapshot is not
// current inventory.
const DEFAULT_INVENTORY_AGE_LIMIT: InventoryAgeLimit = {
  kind: "days",
  days: 30,
};

// Slow-turnover sources, such as heavy-truck or small full-service yards, can
// go months without a new arrival. Give them a longer limit, or "unchecked",
// here. Every other source uses the default. See
// docs/runbooks/source-validation.md.
const INVENTORY_AGE_LIMITS: Partial<
  Record<IngestionSource, InventoryAgeLimit>
> = {
  // Qualified newest arrivals were 20-24 days old. See the evidence table
  // in docs/runbooks/source-validation.md; retain the 60-day qualification window.
  alln1: { kind: "days", days: 60 },
  aplus: { kind: "days", days: 60 },
  aviation: { kind: "days", days: 60 },
  chaz: { kind: "days", days: 60 },
  oemgarage: { kind: "days", days: 60 },
  pratt: { kind: "days", days: 60 },
};

function inventoryAgeLimit(
  source: IngestionSource,
  limits: Partial<
    Record<IngestionSource, InventoryAgeLimit>
  > = INVENTORY_AGE_LIMITS,
): InventoryAgeLimit {
  return limits[source] ?? DEFAULT_INVENTORY_AGE_LIMIT;
}

// Provider dates can be zoneless local times; anything past this is a bad
// value, not an arrival, and must not make a frozen feed look current.
const FUTURE_DATE_TOLERANCE_MS = DAY_MS;

export interface SourceValidationInput {
  source: IngestionSource;
  terminal: boolean;
  uniqueVehicles: number;
  vehiclesProcessed: number;
  duplicateVehicles: number;
  rejectedVehicles: number;
  errors: string[];
  previousAcceptedCount: number | null;
  minimumUniqueInventory?: number;
  /**
   * The newest parseable vehicle date in the snapshot, from
   * newestVehicleArrival. Null when no vehicle carries one, which skips the
   * age check: undated providers and feeds that drop or reformat dates skip this check.
   */
  newestVehicleDate: Date | null;
  /** When the run started; the age check measures from here. */
  validatedAt: Date;
}

export type SourceValidationResult =
  | { status: "accepted"; errors: [] }
  | { status: "rejected"; errors: string[] };

function ratio(numerator: number, denominator: number): number {
  return denominator <= 0 ? 0 : numerator / denominator;
}

/**
 * The newest availableDate among `vehicles`, ignoring missing, unparseable,
 * and future-dated values. Null when none remains.
 */
export function newestVehicleArrival(
  vehicles: Iterable<Pick<CanonicalVehicle, "availableDate">>,
  validatedAt: Date,
): Date | null {
  const latestAllowed = validatedAt.getTime() + FUTURE_DATE_TOLERANCE_MS;
  let newest: number | null = null;
  for (const { availableDate } of vehicles) {
    if (!availableDate) continue;
    const time = Date.parse(availableDate);
    if (Number.isNaN(time) || time > latestAllowed) continue;
    if (newest === null || time > newest) newest = time;
  }
  return newest === null ? null : new Date(newest);
}

export function validateSourceSnapshot(
  input: SourceValidationInput,
  inventoryAgeLimits: Partial<
    Record<IngestionSource, InventoryAgeLimit>
  > = INVENTORY_AGE_LIMITS,
): SourceValidationResult {
  const errors = [...input.errors];
  if (!input.terminal) {
    errors.push(`${input.source} did not provide terminal cursor evidence`);
  }

  const minimum =
    input.minimumUniqueInventory ?? MINIMUM_UNIQUE_INVENTORY[input.source];
  if (input.uniqueVehicles < minimum) {
    errors.push(
      `${input.source} produced ${input.uniqueVehicles} unique vehicles; minimum is ${minimum}`,
    );
  }

  if (
    input.previousAcceptedCount !== null &&
    input.uniqueVehicles <
      Math.floor(input.previousAcceptedCount * MINIMUM_PREVIOUS_RUN_RATIO)
  ) {
    errors.push(
      `${input.source} inventory fell from ${input.previousAcceptedCount} to ${input.uniqueVehicles}, below the 50% drift limit`,
    );
  }

  const ageLimit = inventoryAgeLimit(input.source, inventoryAgeLimits);
  if (input.newestVehicleDate !== null && ageLimit.kind === "days") {
    const ageMs =
      input.validatedAt.getTime() - input.newestVehicleDate.getTime();
    if (ageMs > ageLimit.days * DAY_MS) {
      const ageDays = Math.floor(ageMs / DAY_MS);
      errors.push(
        `${input.source} newest vehicle arrived ${input.newestVehicleDate.toISOString().slice(0, 10)}, ${ageDays} days before this run; a feed with nothing newer than ${ageLimit.days} days is treated as frozen. Its previously published inventory stays in place; check whether the provider moved its inventory to a new system, or set a longer limit for a slow-turnover source in INVENTORY_AGE_LIMITS.`,
      );
    }
  }

  const observed =
    input.uniqueVehicles + input.duplicateVehicles + input.rejectedVehicles;
  const duplicateRatio = ratio(input.duplicateVehicles, observed);
  if (duplicateRatio > MAXIMUM_DUPLICATE_RATIO) {
    errors.push(
      `${input.source} duplicate ratio ${(duplicateRatio * 100).toFixed(1)}% exceeds 25%`,
    );
  }
  const rejectionRatio = ratio(input.rejectedVehicles, observed);
  if (rejectionRatio > MAXIMUM_REJECTION_RATIO) {
    errors.push(
      `${input.source} rejection ratio ${(rejectionRatio * 100).toFixed(1)}% exceeds 10%`,
    );
  }

  return errors.length === 0
    ? { status: "accepted", errors: [] }
    : { status: "rejected", errors: [...new Set(errors)] };
}

export const SourceValidationPolicy = {
  minimumUniqueInventory: MINIMUM_UNIQUE_INVENTORY,
  minimumPreviousRunRatio: MINIMUM_PREVIOUS_RUN_RATIO,
  maximumDuplicateRatio: MAXIMUM_DUPLICATE_RATIO,
  maximumRejectionRatio: MAXIMUM_REJECTION_RATIO,
  defaultInventoryAgeLimit: DEFAULT_INVENTORY_AGE_LIMIT,
  inventoryAgeLimit,
} as const;
